import Foundation

/// WebSocket link to the feed relay. Reconnects by itself.
/// If the network is slow, old frames are dropped: only the newest is sent.
final class FeedClient: NSObject, URLSessionWebSocketDelegate {
    var onOpen: ((Bool) -> Void)?       // called on a background queue
    var onText: ((String) -> Void)?     // called on a background queue
    var onError: ((String) -> Void)?    // why the link failed; called on a background queue

    private let queue = DispatchQueue(label: "viron.feed")
    private lazy var session = URLSession(configuration: .default, delegate: self, delegateQueue: nil)
    private var task: URLSessionWebSocketTask?
    private var url: URL?
    private var wanted = false
    private var isOpen = false
    private var sending = false
    private var waiting: [String: String] = [:]
    private var sendStarted = Date.distantPast
    private var pongAt = Date.distantPast

    // When Wi-Fi drops without a word, the TCP link can stay half open for
    // minutes: no error comes, and a send never finishes. A ping every 2 s
    // finds this, and the link is opened again.
    private static let pingSeconds = 2.0
    private static let deadSeconds = 3.0

    func connect(to url: URL) {
        queue.async {
            self.close()
            self.url = url
            self.wanted = true
            self.open()
        }
    }

    func disconnect() {
        queue.async {
            self.wanted = false
            self.close()
        }
    }

    /// Sends a text message. While a send is in progress, the newest message
    /// of each kind waits, and an older one of the same kind is dropped.
    func send(_ text: String, kind: String = "sense") {
        queue.async { [weak self] in
            guard let self, self.isOpen else { return }
            self.waiting[kind] = text
            self.pump()
        }
    }

    // MARK: - Private (all on `queue`)

    private func open() {
        guard wanted, task == nil, let url else { return }
        let t = session.webSocketTask(with: url)
        task = t
        t.resume()
        listen(t)
    }

    private func pump() {
        guard isOpen, !sending, let task else { return }
        // Sense frames go first.
        guard let kind = waiting["sense"] != nil ? "sense" : waiting.keys.first,
              let text = waiting.removeValue(forKey: kind) else { return }
        sending = true
        sendStarted = Date()
        task.send(.string(text)) { [weak self] error in
            self?.queue.async {
                guard let self, task === self.task else { return }
                self.sending = false
                if error != nil { self.retry(task) } else { self.pump() }
            }
        }
    }

    private func close() {
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        sending = false
        waiting.removeAll()
        setOpen(false)
    }

    private func listen(_ t: URLSessionWebSocketTask) {
        t.receive { [weak self] result in
            self?.queue.async {
                guard let self, t === self.task else { return }
                switch result {
                case .success(let message):
                    if case .string(let text) = message { self.onText?(text) }
                    self.listen(t)
                case .failure:
                    self.retry(t)
                }
            }
        }
    }

    private func retry(_ t: URLSessionWebSocketTask) {
        guard t === task else { return }
        close()
        queue.asyncAfter(deadline: .now() + 1) { self.open() }
    }

    /// Pings the relay while `t` is the open link. No answer, or a send that
    /// does not finish: the link is dead, so open it again.
    private func keepAlive(_ t: URLSessionWebSocketTask) {
        queue.asyncAfter(deadline: .now() + Self.pingSeconds) { [weak self] in
            guard let self, t === self.task, self.isOpen else { return }
            let now = Date()
            let stuck = self.sending && now.timeIntervalSince(self.sendStarted) > Self.deadSeconds
            let silent = now.timeIntervalSince(self.pongAt) > Self.deadSeconds + Self.pingSeconds
            if stuck || silent {
                self.onError?(stuck ? "The link does not send: opening it again" : "No answer from the relay: opening the link again")
                self.retry(t)
                return
            }
            t.sendPing { [weak self] error in
                self?.queue.async {
                    guard let self, t === self.task else { return }
                    if error != nil { self.retry(t) } else { self.pongAt = Date() }
                }
            }
            self.keepAlive(t)
        }
    }

    private func setOpen(_ value: Bool) {
        guard value != isOpen else { return }
        isOpen = value
        onOpen?(value)
    }

    // MARK: - URLSessionWebSocketDelegate

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                    didOpenWithProtocol proto: String?) {
        queue.async {
            guard webSocketTask === self.task else { return }
            self.onError?("")
            self.pongAt = Date()
            self.setOpen(true)
            self.keepAlive(webSocketTask)
        }
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        queue.async { self.retry(webSocketTask) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        queue.async {
            guard let t = task as? URLSessionWebSocketTask else { return }
            if let error, t === self.task, self.wanted {
                let code = (error as NSError).code
                self.onError?("\(error.localizedDescription) (\(code))")
            }
            self.retry(t)
        }
    }
}
