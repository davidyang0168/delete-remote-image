const { Plugin, Notice, PluginSettingTab, Setting, requestUrl } = require("obsidian");

const DEFAULT_SETTINGS = {
    token: '',
    baseUrls: []
};

// --- 设置面板 ---
class DeleteImageSettingTab extends PluginSettingTab {
    constructor(app, plugin) { 
        super(app, plugin); 
        this.plugin = plugin; 
    }
    
    display() {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.createEl('h2', { text: '图床删除配置' });

        new Setting(containerEl)
            .setName('API Token')
            .addText(text => text
                .setValue(this.plugin.settings.token)
                .onChange(async (v) => { 
                    this.plugin.settings.token = v.trim(); 
                    await this.plugin.saveSettings(); 
                }));

        containerEl.createEl('h3', { text: '域名列表' });
        this.plugin.settings.baseUrls.forEach((url, index) => {
            new Setting(containerEl)
                .setName(`域名 ${index + 1}`)
                .addText(text => text
                    .setValue(url)
                    .onChange(async (v) => { 
                        this.plugin.settings.baseUrls[index] = v.trim(); 
                        await this.plugin.saveSettings(); 
                    }))
                .addButton(btn => btn.setButtonText('移除').setWarning().onClick(async () => { 
                    this.plugin.settings.baseUrls.splice(index, 1); 
                    await this.plugin.saveSettings(); 
                    this.display(); 
                }));
        });

        new Setting(containerEl).addButton(btn => btn.setButtonText('添加匹配域名').setCta().onClick(async () => { 
            this.plugin.settings.baseUrls.push(''); 
            await this.plugin.saveSettings(); 
            this.display(); 
        }));
    }
}

// --- 主插件类 ---
module.exports = class DeleteRemoteImagePlugin extends Plugin {
    async onload() {
        await this.loadSettings();
        this.addSettingTab(new DeleteImageSettingTab(this.app, this));

        this.registerEvent(
            this.app.workspace.on("editor-menu", (menu, editor) => {
                const ev = window.event;
                const selection = editor.getSelection();
                
                let textToScan = "";
                // 核心逻辑：选区含链接则处理选区，否则处理鼠标所在行
                const isUrlInSelection = selection && (selection.includes("http://") || selection.includes("https://"));

                if (isUrlInSelection) {
                    textToScan = selection;
                } else if (ev) {
                    const mousePos = editor.posAtMouse(ev);
                    textToScan = editor.getLine(mousePos.line);
                } else {
                    textToScan = editor.getLine(editor.getCursor().line);
                }

                if (!textToScan) return;

                const matchedUrls = this.extractUrls(textToScan);

                if (matchedUrls.length > 0) {
                    menu.addItem((item) => {
                        item
                            .setTitle(`同步删除远程图片 (${matchedUrls.length} 种)`)
                            .setIcon("trash")
                            .onClick(async () => {
                                // 传入 textToScan 锁定初始选区内容，防止循环中因 setValue 导致选区丢失
                                await this.processImageDeletion(editor, matchedUrls, textToScan);
                            });
                    });
                }
            })
        );
    }

    extractUrls(text) {
        const urlSet = new Set();
        for (let baseUrl of this.settings.baseUrls) {
            if (!baseUrl.trim()) continue;
            const escapedBase = baseUrl.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const urlRegex = new RegExp(`${escapedBase}[^\\s)\"\\]]+`, 'g');
            const matches = text.match(urlRegex);
            if (matches) matches.forEach(url => urlSet.add(url));
        }
        return Array.from(urlSet);
    }

    async processImageDeletion(editor, urls, originalScannedText) {
        if (!this.settings.token) {
            new Notice("❌ 请配置 Token");
            return;
        }

        let successCount = 0;
        const mainNotice = new Notice(`🚀 正在检查并处理 ${urls.length} 组图片...`, 0);

        for (const imageUrl of urls) {
            try {
                const activeFile = this.app.workspace.getActiveFile();
                // 使用锁定的 originalScannedText 进行安全检查
                const isSafe = await this.checkIfSafeToDelete(imageUrl, activeFile, editor, originalScannedText);
                
                if (!isSafe) {
                    new Notice(`跳过删除: ${imageUrl.split('/').pop()} (外部仍有引用)`);
                    continue;
                }

                const isDeleted = await this.requestDeleteApi(imageUrl);
                if (isDeleted) {
                    this.replaceUrlInEditor(editor, imageUrl);
                    successCount++;
                    new Notice(`已成功删除: ${imageUrl.split('/').pop()}`);
                } else {
                    new Notice(`❌ 删除失败: ${imageUrl.split('/').pop()}`);
                }
            } catch (e) {
                console.error("处理单张图片出错:", e);
            }
        }

        mainNotice.hide();
        new Notice(`✅ 处理完成：成功删除 ${successCount} 组图片。`, 5000);
    }

    async checkIfSafeToDelete(targetUrl, activeFile, editor, originalScannedText) {
        const files = this.app.vault.getMarkdownFiles();
        const escapedUrl = targetUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const urlRegex = new RegExp(escapedUrl, 'g');

        // 1. 检查其它文档
        for (const file of files) {
            if (file.path === activeFile.path) continue;
            const content = await this.app.vault.cachedRead(file);
            if (content.includes(targetUrl)) return false; 
        }

        // 2. 检查当前文档内部：全文引用次数 vs 初始锁定区域引用次数
        const fullContent = editor.getValue();
        const totalOccurrences = (fullContent.match(urlRegex) || []).length;

        // 直接使用传入的锁定文本进行计数，不再实时读取 editor 的 Selection
        const scannedOccurrences = (originalScannedText.match(urlRegex) || []).length;

        // 如果全文次数 > 锁定内容中的次数，说明选区外还有，不能删远程
        return totalOccurrences <= scannedOccurrences;
    }

    async requestDeleteApi(imageUrl) {
        try {
            const apiDeleteUrl = imageUrl.replace('/file/', '/api/manage/delete/');
            const response = await requestUrl({
                url: apiDeleteUrl,
                method: 'DELETE',
                headers: {
                    'Authorization': `Bearer ${this.settings.token}`,
                    'Accept': 'application/json'
                }
            });
            return response.status === 200;
        } catch (e) {
            return false;
        }
    }

    replaceUrlInEditor(editor, url) {
        const content = editor.getValue();
        const escapedUrl = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const fullMarkdownRegex = new RegExp(`!?\\[.*?\\]\\(${escapedUrl}(\\s+".*?")?\\s*\\)|${escapedUrl}`, 'g');
        
        const cursor = editor.getCursor();
        const scrollInfo = editor.getScrollInfo();
        const newContent = content.replace(fullMarkdownRegex, "");

        if (content !== newContent) {
            editor.setValue(newContent);

            // 保护性光标恢复
            const lineCount = editor.lineCount();
            let targetLine = Math.min(cursor.line, lineCount - 1);
            if (targetLine < 0) targetLine = 0;

            const lineContent = editor.getLine(targetLine);
            let targetCh = Math.min(cursor.ch, lineContent ? lineContent.length : 0);

            try {
                editor.setCursor({ line: targetLine, ch: targetCh });
                editor.scrollTo(scrollInfo.left, scrollInfo.top);
            } catch (e) {
                editor.setCursor({ line: 0, ch: 0 });
            }
        }
    }

    async loadSettings() { this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData()); }
    async saveSettings() { await this.saveData(this.settings); }
};