import CarPlay
import Combine
import UIKit

/// The phone owns the call. A scene may come and go without changing its lifetime.
@available(iOS 26.4, *)
@MainActor
final class CarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
    private var controller: CPInterfaceController?
    private var transitioning = false
    private var observation: AnyCancellable?
    private var template: CPVoiceControlTemplate?

    func templateApplicationScene(
        _ scene: CPTemplateApplicationScene,
        didConnect interfaceController: CPInterfaceController
    ) {
        let session = Services.session
        session.connectCarPlay()
        controller = interfaceController
        let root = CPListTemplate(title: "T3 Voice", sections: [])
        root.emptyViewTitleVariants = [CarPlayStatus.idle.rawValue]
        interfaceController.setRootTemplate(root, animated: false) { [weak self, weak interfaceController] success, _ in
            guard success, let self, let interfaceController, self.controller === interfaceController else { return }
            // Published replays the latest state, including changes while installing the root.
            self.observation = session.$state.removeDuplicates().sink { [weak self] state in
                self?.render(state)
            }
        }
    }

    func templateApplicationScene(
        _ scene: CPTemplateApplicationScene,
        didDisconnectInterfaceController interfaceController: CPInterfaceController
    ) {
        guard controller === interfaceController else { return }
        controller = nil
        transitioning = false
        observation = nil
        template = nil
    }

    private func render(_ state: SessionState) {
        guard let controller, !transitioning else { return }
        let status = CarPlayStatus(state)
        if status == .idle {
            guard template != nil else { return }
            transitioning = true
            controller.dismissTemplate(animated: false) { [weak self, weak controller] success, _ in
                guard let self, let controller, self.controller === controller else { return }
                self.transitioning = false
                if success {
                    self.template = nil
                    self.render(Services.session.state)
                }
            }
            return
        }

        guard let template else {
            // Voice control is a modal template. Its first state is visible immediately.
            let statuses = [status] + CarPlayStatus.allCases.filter { $0 != status && $0 != .idle }
            let screen = CPVoiceControlTemplate(voiceControlStates: statuses.map {
                CPVoiceControlState(identifier: $0.rawValue, titleVariants: [$0.rawValue],
                                    image: nil, repeats: false)
            })
            transitioning = true
            controller.presentTemplate(screen, animated: false) { [weak self, weak controller] success, _ in
                guard let self, let controller, self.controller === controller else { return }
                self.transitioning = false
                if success {
                    self.template = screen
                    self.render(Services.session.state)
                }
            }
            return
        }

        if template.activeStateIdentifier != status.rawValue {
            template.activateVoiceControlState(withIdentifier: status.rawValue)
        }
        template.leadingNavigationBarButtons = []
        template.trailingNavigationBarButtons = []
        if case let .live(muted) = state {
            let mute = CPBarButton(title: muted ? "Réactiver le micro" : "Couper le micro") { [weak self] button in
                Task { @MainActor in
                    guard self?.template?.leadingNavigationBarButtons.first === button,
                          Services.session.state == state else { return }
                    await Services.session.toggleMute()
                }
            }
            template.leadingNavigationBarButtons = [mute]
        }
        if state.isLive || state == .connecting {
            let end = CPBarButton(title: "Terminer") { [weak self] button in
                Task { @MainActor in
                    guard self?.template?.trailingNavigationBarButtons.first === button else { return }
                    await Services.session.end()
                }
            }
            template.trailingNavigationBarButtons = [end]
        }
    }
}
