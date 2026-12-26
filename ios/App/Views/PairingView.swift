import AVFoundation
import SwiftUI
import VisionKit

/// First launch: scan the QR code that `t3-voice pair` shows on the server.
struct PairingView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @FocusState private var editingName: Bool
    @State private var camera = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var showHelp = false
    @State private var cameraFailed = false

    private let accent = Color(red: 0.73, green: 0.68, blue: 1)
    private let glow = LinearGradient(
        colors: [.cyan, .indigo, .purple, .cyan], startPoint: .topLeading, endPoint: .bottomTrailing
    )

    var body: some View {
        ScrollView {
            VStack(spacing: 24) {
                HStack(spacing: 10) {
                    Image(systemName: "waveform")
                        .font(.title3.bold())
                        .frame(width: 38, height: 38)
                        .background(.indigo.opacity(0.25), in: Circle())
                        .overlay(Circle().stroke(glow, lineWidth: 1.5))
                        .accessibilityHidden(true)
                    Text("T3 Voice").font(.title3.bold())
                }
                .padding(.bottom, 8)
                VStack(spacing: 10) {
                    Text("Connecte ton iPhone")
                        .font(.system(.largeTitle, design: .rounded, weight: .bold))
                        .accessibilityAddTraits(.isHeader)
                    Text("Place le QR code de ton compagnon dans le cadre.")
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: 300)
                }
                viewfinder
                deviceName
                Button {
                    editingName = false
                    showHelp = true
                } label: {
                    Label("Où trouver le QR code ?", systemImage: "questionmark.circle")
                        .font(.callout.weight(.medium))
                        .frame(minHeight: 44)
                }
            }
            .multilineTextAlignment(.center)
            .padding(.horizontal, 24)
            .padding(.vertical, 32)
            .frame(maxWidth: 440)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .background {
            RadialGradient(
                colors: [Color(red: 0.18, green: 0.14, blue: 0.39), Color(red: 0.035, green: 0.04, blue: 0.095)],
                center: .center, startRadius: 0, endRadius: 380
            ).ignoresSafeArea()
        }
        .preferredColorScheme(.dark)
        .tint(accent)
        .task {
            if camera == .notDetermined && DataScannerViewController.isSupported {
                _ = await AVCaptureDevice.requestAccess(for: .video)
            }
            refreshCamera()
        }
        .onChange(of: scenePhase) { if scenePhase == .active { refreshCamera() } }
        .alert("Obtenir un QR code", isPresented: $showHelp) {
            Button("Compris", role: .cancel) {}
        } message: {
            Text("Sur le serveur du compagnon, lance t3-voice pair. Scanne le code affiché dans les 5 minutes. Il ne fonctionne qu’une fois. Garde-le privé.")
        }
    }

    private var deviceName: some View {
        HStack(spacing: 14) {
            Image(systemName: "iphone")
                .font(.title2)
                .foregroundStyle(accent)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text("Nom de cet iPhone").font(.caption).foregroundStyle(.secondary)
                TextField("iPhone", text: $model.deviceName)
                    .accessibilityLabel("Nom de cet iPhone")
                    .multilineTextAlignment(.leading)
                    .focused($editingName)
                    .submitLabel(.done)
                    .onSubmit { editingName = false }
            }
            Button { editingName.toggle() } label: {
                Image(systemName: editingName ? "checkmark" : "pencil")
                    .frame(width: 44, height: 44)
            }
            .accessibilityLabel(editingName ? "Terminer" : "Modifier le nom")
        }
        .padding(.leading, 18)
        .padding(.trailing, 6)
        .padding(.vertical, 10)
        .background(.white.opacity(0.065), in: RoundedRectangle(cornerRadius: 20))
        .overlay(RoundedRectangle(cornerRadius: 20).stroke(.white.opacity(0.12)))
        .disabled(model.pairingStatus == .pairing)
    }

    private var viewfinder: some View {
        let shape = RoundedRectangle(cornerRadius: 34, style: .continuous)
        return ZStack {
            shape.fill(.black.opacity(0.48)).aspectRatio(1, contentMode: .fit)
            switch model.pairingStatus {
            case .scanning:
                scanner
            case .pairing:
                ProgressView("Connexion en cours…").tint(.white)
            case let .failed(message):
                notice("exclamationmark.triangle", message) {
                    Button("Scanner à nouveau") { model.retryScanning() }
                }
            }
        }
        .frame(maxWidth: 304)
        .clipShape(shape)
        .overlay(shape.stroke(glow, lineWidth: 2).allowsHitTesting(false))
        .shadow(color: .indigo.opacity(0.44), radius: 24)
        .padding(.vertical, 6)
    }

    @ViewBuilder
    private var scanner: some View {
        if !DataScannerViewController.isSupported {
            notice("camera.fill", "Cet appareil ne prend pas en charge le scan de QR codes.") { EmptyView() }
        } else if camera == .notDetermined {
            ProgressView().accessibilityLabel("Accès à la caméra")
        } else if camera != .authorized {
            notice("camera.fill", "Autorise la caméra pour scanner le QR code.") {
                Button("Ouvrir les réglages") {
                    if let settings = URL(string: UIApplication.openSettingsURLString) { openURL(settings) }
                }
            }
        } else if editingName || showHelp || scenePhase != .active {
            Image(systemName: "qrcode.viewfinder").font(.largeTitle).foregroundStyle(accent)
        } else if cameraFailed || !DataScannerViewController.isAvailable {
            notice("camera.fill", "Caméra indisponible. Vérifie les réglages de ton iPhone.") {
                Button("Réessayer") { refreshCamera() }
            }
        } else {
            QRScannerView(
                onScan: { text in Task { await model.scanned(text) } },
                onFailure: { cameraFailed = true }
            )
            .id(model.scanAttempt)
            .aspectRatio(1, contentMode: .fit)
            .overlay {
                ScannerCorners()
                    .stroke(.white, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                    .shadow(radius: 3)
                    .padding(28)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
            .accessibilityLabel("Scanner le QR code du compagnon")
        }
    }

    private func refreshCamera() {
        camera = AVCaptureDevice.authorizationStatus(for: .video)
        cameraFailed = false
    }

    private func notice<Actions: View>(_ symbol: String, _ text: String, @ViewBuilder actions: () -> Actions) -> some View {
        VStack(spacing: 16) {
            Image(systemName: symbol).font(.title).foregroundStyle(accent).accessibilityHidden(true)
            Text(text).font(.callout)
            actions().buttonStyle(.bordered)
        }
        .padding(24)
        .fixedSize(horizontal: false, vertical: true)
    }
}

private struct ScannerCorners: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        for x in [rect.minX, rect.maxX] {
            for y in [rect.minY, rect.maxY] {
                let dx: CGFloat = x == rect.minX ? 1 : -1
                let dy: CGFloat = y == rect.minY ? 1 : -1
                path.move(to: CGPoint(x: x + 24 * dx, y: y))
                path.addLine(to: CGPoint(x: x + 12 * dx, y: y))
                path.addQuadCurve(to: CGPoint(x: x, y: y + 12 * dy), control: CGPoint(x: x, y: y))
                path.addLine(to: CGPoint(x: x, y: y + 24 * dy))
            }
        }
        return path
    }
}

/// The camera, reading QR codes. Each code is passed to `onScan` when the camera first sees it.
struct QRScannerView: UIViewControllerRepresentable {
    let onScan: @MainActor (String) -> Void
    let onFailure: @MainActor () -> Void

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            isHighlightingEnabled: true
        )
        scanner.delegate = context.coordinator
        do {
            try scanner.startScanning()
        } catch {
            Task { @MainActor in onFailure() }
        }
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.delegate = nil
        scanner.stopScanning()
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onScan: onScan)
    }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let onScan: @MainActor (String) -> Void

        init(onScan: @escaping @MainActor (String) -> Void) {
            self.onScan = onScan
        }

        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            for item in addedItems {
                if case let .barcode(barcode) = item, let text = barcode.payloadStringValue {
                    onScan(text)
                }
            }
        }
    }
}
