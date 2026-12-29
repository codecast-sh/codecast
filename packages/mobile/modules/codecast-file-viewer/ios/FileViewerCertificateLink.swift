// The one place the file viewer reaches into the client certificate module: it hands the download that
// module's answer to a certificate request and its reading of a refused one. Not built by the viewer's
// own Swift tests, which inject a stand-in instead.

import Foundation
// The client certificate module's own tests compile this file beside its sources, with no module to import.
#if canImport(CodecastClientCert)
import CodecastClientCert
#endif

enum FileViewerCertificateLink {
    static func install() {
        FileViewerDownload.certificate = FileViewerCertificate(
            answer: { task, challenge in
                let answer = ClientCertChallenge.answer(task: task, challenge: challenge)
                return (answer.disposition, answer.credential, answer.ask.map { ($0.presented, $0.at) })
            },
            refusal: { error, task, ask in
                let kind = ClientCertChallenge.refusal(of: error, task: task, ask: ask.map { ClientCertChallenge.Ask(presented: $0.presented, at: $0.at) })
                switch kind {
                case "required": return .certRequired
                case "rejected": return .certRejected
                default: return nil
                }
            },
            armed: { ClientCertChallenge.isArmed(url: $0) }
        )
    }
}
