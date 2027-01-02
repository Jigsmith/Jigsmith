import SwiftUI

/// The gallery’s type, colors and spacing, for the few screens that are native.
extension Font {
    /// The gallery’s text face at a system style’s size. It grows with that style.
    static func brand(_ style: TextStyle = .body, _ weight: Weight = .regular) -> Font {
        .custom("Schibsted Grotesk", size: style.size, relativeTo: style).weight(weight)
    }

    /// The gallery’s headline face, which comes in one weight.
    static func headline(size: CGFloat, italic: Bool = false) -> Font {
        .custom(italic ? BrandType.headlineItalic : BrandType.headline, size: size, relativeTo: .largeTitle)
    }
}

private extension Font.TextStyle {
    /// The system’s own size for the style at the standard text setting.
    var size: CGFloat {
        switch self {
        case .largeTitle: 34
        case .title: 28
        case .title2: 22
        case .title3: 20
        case .callout: 16
        case .subheadline: 15
        case .footnote: 13
        case .caption, .caption2: 12
        default: 17
        }
    }
}

@MainActor
enum BrandType {
    nonisolated static let headline = "Fraunces-9ptBlack"
    nonisolated static let headlineItalic = "Fraunces-9ptBlackItalic"
    nonisolated static let label = "SchibstedGrotesk-Regular_SemiBold"

    /// SwiftUI leaves the type of navigation titles to UIKit.
    static func useInNavigationTitles() {
        let bar = UINavigationBar.appearance()
        let ink = UIColor(resource: .ink)
        bar.largeTitleTextAttributes = [.font: scaled(headline, 30, .largeTitle), .foregroundColor: ink]
        bar.titleTextAttributes = [.font: scaled(label, 17, .headline), .foregroundColor: ink]
    }

    private static func scaled(_ name: String, _ size: CGFloat, _ style: UIFont.TextStyle) -> UIFont {
        let font = UIFont(name: name, size: size) ?? .systemFont(ofSize: size, weight: .semibold)
        return UIFontMetrics(forTextStyle: style).scaledFont(for: font)
    }
}

/// Rows on the gallery’s paper, the body of every native sheet.
struct SheetPage<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        List {
            Group { content }.listRowBackground(Color.panel)
        }
        .font(.brand())
        .foregroundStyle(.ink)
        .scrollContentBackground(.hidden)
        .background(.paper)
    }
}

/// Names a group of rows.
struct SheetHeading: View {
    private let title: Text
    init(_ title: LocalizedStringKey) { self.title = Text(title) }
    init(verbatim title: String) { self.title = Text(verbatim: title) }

    var body: some View {
        title.font(.brand(.subheadline, .semibold)).foregroundStyle(.ink).textCase(nil)
    }
}

/// What a reader may want to know about the rows above it.
struct SheetNote: View {
    let text: LocalizedStringKey
    init(_ text: LocalizedStringKey) { self.text = text }

    var body: some View { Text(text).font(.brand(.footnote)).foregroundStyle(.mutedInk) }
}

/// A row with a short name and the detail under it.
struct TitledRow: View {
    let title: Text
    let detail: Text

    init(_ title: LocalizedStringKey, _ detail: LocalizedStringKey) {
        self.title = Text(title)
        self.detail = Text(detail)
    }

    init(verbatim title: String, _ detail: String) {
        self.title = Text(verbatim: title)
        self.detail = Text(verbatim: detail)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            title.font(.brand(.body, .semibold))
            detail.font(.brand(.subheadline)).foregroundStyle(.mutedInk)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

/// The one action a screen is for, drawn like the gallery’s own.
struct PrimaryButton: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.brand(.body, .semibold))
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16).padding(.vertical, 4)
            .frame(maxWidth: .infinity, minHeight: 50)
            .foregroundStyle(.panel).tint(.panel)
            .background(.ink, in: RoundedRectangle(cornerRadius: 8))
            .opacity(enabled ? (configuration.isPressed ? 0.8 : 1) : 0.5)
    }
}

extension View {
    /// Lets a primary button take a whole row of a sheet.
    func fillsRow() -> some View {
        listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
    }
}
