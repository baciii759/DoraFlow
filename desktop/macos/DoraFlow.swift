import Cocoa
import WebKit

final class DoraFlowAppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var serverProcess: Process?
    private var ownsServer = false
    private var activeDownloads: [WKDownload: URL] = [:]
    private let port: Int = Int(ProcessInfo.processInfo.environment["DORAFLOW_PORT"] ?? "4179") ?? 4179
    private var baseURL: URL { URL(string: "http://127.0.0.1:\(port)")! }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenus()
        setupWindow()
        showSplash(message: "正在连接 DoraFlow 本地工作台…")
        startOrAttachServer()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            window.makeKeyAndOrderFront(nil)
        }
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        guard ownsServer, let proc = serverProcess, proc.isRunning else { return }
        proc.terminate()
        let deadline = Date().addingTimeInterval(4.0)
        while proc.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if proc.isRunning {
            kill(proc.processIdentifier, SIGKILL)
        }
    }

    private func setupWindow() {
        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.websiteDataStore = .default()

        webView = WKWebView(frame: .zero, configuration: config)
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        if #available(macOS 13.3, *) {
            webView.isInspectable = true
        }

        let rect = NSRect(x: 0, y: 0, width: 1360, height: 880)
        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "DoraFlow"
        window.minSize = NSSize(width: 960, height: 640)
        window.backgroundColor = NSColor(srgbRed: 0.92, green: 0.96, blue: 1.0, alpha: 1.0)
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("DoraFlowMainWindow")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func setupMenus() {
        let mainMenu = NSMenu()

        // App Menu
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "DoraFlow")
        appMenu.addItem(withTitle: "关于 DoraFlow", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "插件配置…", action: #selector(openPlugins), keyEquivalent: ",")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 DoraFlow", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "全部显示", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 DoraFlow", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        // Navigation Menu
        let navMenuItem = NSMenuItem()
        let navMenu = NSMenu(title: "工作台")
        navMenu.addItem(withTitle: "新建需求 / 首页", action: #selector(openHome), keyEquivalent: "n")
        navMenu.addItem(withTitle: "需求管理", action: #selector(openRequirements), keyEquivalent: "2")
        navMenu.addItem(withTitle: "插件配置", action: #selector(openPlugins), keyEquivalent: "3")
        navMenu.addItem(.separator())
        navMenu.addItem(withTitle: "重新加载页面", action: #selector(reloadPage), keyEquivalent: "r")
        navMenu.addItem(withTitle: "返回上一页", action: #selector(goBack), keyEquivalent: "[")
        navMenu.addItem(withTitle: "前进下一页", action: #selector(goForward), keyEquivalent: "]")
        navMenu.addItem(.separator())
        navMenu.addItem(withTitle: "在默认浏览器中打开", action: #selector(openInBrowser), keyEquivalent: "o")
        navMenuItem.submenu = navMenu
        mainMenu.addItem(navMenuItem)

        // Standard Edit Menu (required for Cmd+C / Cmd+V / Cmd+A / Cmd+Z inside WKWebView)
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        // Window Menu
        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }

    @objc private func openHome() { loadPath("/") }
    @objc private func openRequirements() { loadPath("/requirements") }
    @objc private func openPlugins() { loadPath("/plugins") }
    @objc private func reloadPage() { webView.reload() }
    @objc private func goBack() { if webView.canGoBack { webView.goBack() } }
    @objc private func goForward() { if webView.canGoForward { webView.goForward() } }
    @objc private func openInBrowser() {
        NSWorkspace.shared.open(webView.url ?? baseURL)
    }

    private func loadPath(_ path: String) {
        if let target = URL(string: path, relativeTo: baseURL) {
            webView.load(URLRequest(url: target))
        }
    }

    private func showSplash(message: String, isError: Bool = false) {
        let escaped = message
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        let html = """
        <!doctype html>
        <html lang="zh-CN"><head><meta charset="utf-8"><style>
        html,body{height:100%;margin:0;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;background:linear-gradient(155deg,#e6f4ff 0%,#f7fbff 55%,#fff9e8 100%);display:grid;place-items:center;color:#142336;}
        .card{padding:36px 44px;border-radius:26px;background:rgba(255,255,255,0.78);backdrop-filter:blur(24px);border:1px solid rgba(255,255,255,0.92);box-shadow:0 24px 60px rgba(0,104,178,0.12);text-align:center;max-width:460px;}
        .badge{display:inline-flex;align-items:center;justify-content:center;width:54px;height:54px;border-radius:16px;background:linear-gradient(180deg,#34b8ff,#0086d6);color:#fff;font-weight:700;font-size:22px;margin-bottom:16px;box-shadow:0 8px 20px rgba(0,150,230,0.28);}
        h1{margin:0 0 8px;font-size:20px;font-weight:600;letter-spacing:-0.02em;}
        p{margin:0;font-size:13px;line-height:1.6;color:\(isError ? "#c62828" : "#51657d");white-space:pre-wrap;}
        </style></head><body><div class="card"><div class="badge">D</div><h1>DoraFlow</h1><p>\(escaped)</p></div></body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    private func checkHealth(completion: @escaping (Bool) -> Void) {
        let url = baseURL.appendingPathComponent("api/health")
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 1.2)
        req.httpMethod = "GET"
        URLSession.shared.dataTask(with: req) { data, response, _ in
            let ok = (response as? HTTPURLResponse)?.statusCode == 200 && (data.flatMap { String(data: $0, encoding: .utf8)?.contains("\"ok\":true") } ?? false)
            DispatchQueue.main.async { completion(ok) }
        }.resume()
    }

    private func startOrAttachServer() {
        checkHealth { [weak self] healthy in
            guard let self = self else { return }
            if healthy {
                self.ownsServer = false
                self.loadPath("/")
                return
            }
            self.launchEmbeddedServer()
        }
    }

    private func resolveAppDirectory() -> String? {
        if let envDir = ProcessInfo.processInfo.environment["DORAFLOW_PROJECT_DIR"],
           FileManager.default.fileExists(atPath: (envDir as NSString).appendingPathComponent("server/index.mjs")) {
            return envDir
        }
        if let resDir = Bundle.main.resourcePath {
            let bundledApp = (resDir as NSString).appendingPathComponent("app")
            if FileManager.default.fileExists(atPath: (bundledApp as NSString).appendingPathComponent("server/index.mjs")) {
                return bundledApp
            }
        }
        return nil
    }

    private func resolveNodeBinary() -> String? {
        let fm = FileManager.default
        var candidates: [String] = []
        if let infoNode = Bundle.main.object(forInfoDictionaryKey: "NodeBinaryPath") as? String, !infoNode.isEmpty {
            candidates.append(infoNode)
        }
        if let envNode = ProcessInfo.processInfo.environment["DORAFLOW_NODE_BIN"], !envNode.isEmpty {
            candidates.append(envNode)
        }
        candidates.append(contentsOf: [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
        ])
        let home = NSHomeDirectory()
        let nvmDir = (home as NSString).appendingPathComponent(".nvm/versions/node")
        if let versions = try? fm.contentsOfDirectory(atPath: nvmDir) {
            for v in versions.sorted().reversed() {
                candidates.append("\(nvmDir)/\(v)/bin/node")
            }
        }
        for path in candidates where fm.isExecutableFile(atPath: path) {
            return path
        }
        return nil
    }

    private func launchEmbeddedServer() {
        guard let appDir = resolveAppDirectory() else {
            showSplash(message: "未找到内置 DoraFlow 服务端文件（Contents/Resources/app/server/index.mjs）。", isError: true)
            return
        }
        guard let nodeBin = resolveNodeBinary() else {
            showSplash(message: "未找到 Node.js (>= 22) 运行环境，请安装 Node.js 后重试。", isError: true)
            return
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = ["server/index.mjs"]
        proc.currentDirectoryURL = URL(fileURLWithPath: appDir)

        var env = ProcessInfo.processInfo.environment
        let nodeDir = (nodeBin as NSString).deletingLastPathComponent
        let home = NSHomeDirectory()
        let extraPaths = [
            nodeDir,
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "\(home)/.local/bin",
            "\(home)/.codex/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ]
        let existingPath = env["PATH"] ?? ""
        env["PATH"] = (extraPaths + existingPath.split(separator: ":").map(String.init)).joined(separator: ":")
        env["PORT"] = String(port)
        env["NODE_NO_WARNINGS"] = "1"
        proc.environment = env

        let stderrPipe = Pipe()
        proc.standardError = stderrPipe
        proc.standardOutput = FileHandle.nullDevice

        do {
            try proc.run()
            serverProcess = proc
            ownsServer = true
        } catch {
            showSplash(message: "启动本地服务失败：\(error.localizedDescription)", isError: true)
            return
        }

        pollUntilReady(attemptsRemaining: 60, stderrPipe: stderrPipe)
    }

    private func pollUntilReady(attemptsRemaining: Int, stderrPipe: Pipe) {
        checkHealth { [weak self] healthy in
            guard let self = self else { return }
            if healthy {
                self.loadPath("/")
                return
            }
            if let proc = self.serverProcess, !proc.isRunning {
                let errData = stderrPipe.fileHandleForReading.readDataToEndOfFile()
                let errText = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                self.showSplash(message: "本地服务已退出（代码 \(proc.terminationStatus)）。\n\(errText)", isError: true)
                return
            }
            if attemptsRemaining <= 0 {
                self.showSplash(message: "等待 DoraFlow 本地服务响应超时，请确认端口 \(self.port) 未被其他程序占用。", isError: true)
                return
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                self.pollUntilReady(attemptsRemaining: attemptsRemaining - 1, stderrPipe: stderrPipe)
            }
        }
    }

    // MARK: - WKUIDelegate

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = "DoraFlow"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "DoraFlow"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn)
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let host = url.host?.lowercased() ?? ""
        let isLocal = host == "127.0.0.1" || host == "localhost" || url.scheme == "about"
        if !isLocal && (url.scheme == "http" || url.scheme == "https") {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if let http = navigationResponse.response as? HTTPURLResponse,
           let disposition = http.value(forHTTPHeaderField: "Content-Disposition"),
           disposition.lowercased().contains("attachment") {
            decisionHandler(.download)
            return
        }
        decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let title = webView.title, !title.isEmpty {
            window.title = title
        }
    }

    // MARK: - WKDownloadDelegate

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        panel.beginSheetModal(for: window) { result in
            if result == .OK, let url = panel.url {
                self.activeDownloads[download] = url
                completionHandler(url)
            } else {
                completionHandler(nil)
            }
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        activeDownloads.removeValue(forKey: download)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        activeDownloads.removeValue(forKey: download)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = DoraFlowAppDelegate()
app.delegate = delegate
app.run()
