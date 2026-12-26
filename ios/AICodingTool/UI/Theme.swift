import SwiftUI
import UIKit

/// The desktop's theme as the phone wears it: the primitives from `Themes.json`, which
/// `scripts/generate-ios-themes.mts` writes from the desktop's own `themes.css`, and the tokens the
/// phone derives from them.
struct Palette: Equatable {
    let id: String
    let dark: Bool
    private let colors: [String: RGB]

    struct RGB: Equatable {
        var red: Double
        var green: Double
        var blue: Double

        init(red: Double, green: Double, blue: Double) {
            self.red = red
            self.green = green
            self.blue = blue
        }

        init?(hex: String) {
            var digits = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
            if digits.count == 3 || digits.count == 4 { digits = digits.map { "\($0)\($0)" }.joined() }
            guard digits.count == 6 || digits.count == 8, let value = UInt64(digits.prefix(6), radix: 16) else { return nil }
            red = Double((value >> 16) & 0xff) / 255
            green = Double((value >> 8) & 0xff) / 255
            blue = Double(value & 0xff) / 255
        }

        /// `color-mix(in srgb, self share%, other)`.
        func mixed(_ share: Double, _ other: RGB) -> RGB {
            RGB(red: red * share + other.red * (1 - share), green: green * share + other.green * (1 - share), blue: blue * share + other.blue * (1 - share))
        }

        var color: Color { Color(red: red, green: green, blue: blue) }

        var css: String { "rgb(\(Int((red * 255).rounded())), \(Int((green * 255).rounded())), \(Int((blue * 255).rounded())))" }
    }

    private func raw(_ name: String) -> RGB {
        colors[name] ?? colors["fg-0"] ?? RGB(red: 0.5, green: 0.5, blue: 0.5)
    }

    private func value(_ name: String, or fallback: String) -> RGB {
        colors[name] ?? raw(fallback)
    }

    var canvas: Color { raw("bg-0").color }
    var sunken: Color { raw("bg-1").color }
    var surface: Color { raw("bg-2").color }
    var menu: Color { raw("bg-3").color }
    var raised: Color { raw("bg-4").color }
    var active: Color { raw("bg-5").color }
    var line: Color { raw("line-1").color }
    var lineSoft: Color { raw("line-0").color }
    var lineStrong: Color { raw("line-2").color }
    var ink: Color { raw("fg-0").color }
    var inkSoft: Color { raw("fg-0").mixed(0.6, raw("fg-1")).color }
    var inkDim: Color { raw("fg-1").color }
    var mutedStrong: Color { raw("fg-2").color }
    var muted: Color { raw("fg-3").color }
    var quiet: Color { raw("fg-4").color }
    var quietSoft: Color { raw("fg-5").color }
    var accent: Color { raw("accent").color }
    var accentInk: Color { raw("accent-ink").color }
    var accentSurface: Color { raw("accent").mixed(0.09, raw("bg-0")).color }
    var accentChip: Color { raw("accent").mixed(0.17, raw("bg-1")).color }
    var accentLine: Color { raw("accent").mixed(0.32, raw("bg-5")).color }
    var success: Color { value("success-text", or: "success").color }
    var danger: Color { value("danger-text", or: "danger").color }
    var dangerSurface: Color { raw("danger").mixed(0.10, raw("bg-1")).color }
    var info: Color { value("info-text", or: "info").color }
    var warning: Color { raw("warning").color }
    var link: Color { raw("link").color }
    var contrast: Color { raw("contrast").color }
    var contrastInk: Color { raw("contrast-ink").color }
    var codeSurface: Color { raw("bg-4").color }
    var codeInk: Color { raw("ansi-white").color }
    var diffAddSurface: Color { raw("success").mixed(0.12, raw("bg-0")).color }
    var diffAddGutter: Color { raw("success").mixed(0.18, raw("bg-1")).color }
    var diffDeleteSurface: Color { raw("danger").mixed(0.12, raw("bg-0")).color }
    var diffDeleteGutter: Color { raw("danger").mixed(0.18, raw("bg-1")).color }
    var hunkSurface: Color { raw("info").mixed(0.08, raw("bg-1")).color }

    private static let ansiNames = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"]

    /// A terminal's color as it names them: one of its 256 by number, the first sixteen being the theme's own, or "#rrggbb".
    func terminal(_ name: String) -> UIColor {
        let rgb: RGB = if let number = Int(name) {
            switch number {
            case 0..<8: raw("ansi-\(Self.ansiNames[number])")
            case 8..<16: raw("ansi-bright-\(Self.ansiNames[number - 8])")
            case 16..<232: RGB(red: Self.cube((number - 16) / 36), green: Self.cube((number - 16) / 6 % 6), blue: Self.cube((number - 16) % 6))
            default: RGB(red: Self.gray(number), green: Self.gray(number), blue: Self.gray(number))
            }
        } else {
            RGB(hex: name) ?? raw("ansi-white")
        }
        return UIColor(rgb.color)
    }

    private static func cube(_ step: Int) -> Double { step == 0 ? 0 : Double(55 + step * 40) / 255 }
    private static func gray(_ number: Int) -> Double { Double(8 + (min(number, 255) - 232) * 10) / 255 }

    var scheme: ColorScheme { dark ? .dark : .light }

    /// The custom properties a `visual` block is styled with, from the same primitives the desktop gives them.
    var visualColors: [String: String] {
        let tokens: [(String, RGB)] = [
            ("--color-bg", raw("bg-0")),
            ("--color-surface", raw("bg-1")),
            ("--color-surface-raised", raw("bg-2")),
            ("--color-surface-hover", raw("bg-4")),
            ("--color-text", raw("fg-0")),
            ("--color-text-secondary", raw("fg-2")),
            ("--color-text-tertiary", raw("fg-4")),
            ("--color-border", raw("line-1")),
            ("--color-border-strong", raw("line-3")),
            ("--color-accent", raw("accent")),
            ("--color-on-accent", raw("accent-ink")),
            ("--color-success", value("success-text", or: "success")),
            ("--color-warning", raw("ansi-yellow")),
            ("--color-danger", value("danger-text", or: "danger")),
            ("--color-info", value("info-text", or: "info")),
            ("--series-1", raw("ansi-blue")),
            ("--series-2", raw("ansi-green")),
            ("--series-3", raw("ansi-yellow")),
            ("--series-4", raw("ansi-magenta")),
            ("--series-5", raw("ansi-cyan")),
            ("--series-6", raw("ansi-red")),
        ]
        return Dictionary(uniqueKeysWithValues: tokens.map { ($0.0, $0.1.css) })
    }

    static let all: [String: Palette] = {
        guard let url = Bundle.main.url(forResource: "Themes", withExtension: "json"), let data = try? Data(contentsOf: url), let themes = try? JSONDecoder().decode([String: [String: String]].self, from: data) else { return [:] }
        return themes.reduce(into: [:]) { result, entry in
            let colors = entry.value.compactMapValues(RGB.init(hex:))
            result[entry.key] = Palette(id: entry.key, dark: entry.value["color-scheme"] != "light", colors: colors)
        }
    }()

    static let fallbackDark = all["aicodingtool-dark"] ?? Palette(id: "aicodingtool-dark", dark: true, colors: [:])
    static let fallbackLight = all["aicodingtool-light"] ?? Palette(id: "aicodingtool-light", dark: false, colors: [:])

    /// The face the phone wears: the desktop's own when it chose one, the phone's appearance on "auto".
    static func resolve(_ theme: MobileTheme, systemDark: Bool) -> Palette {
        let dark = theme.mode == "auto" ? systemDark : theme.mode != "light"
        return all[dark ? theme.dark : theme.light] ?? (dark ? fallbackDark : fallbackLight)
    }
}

private struct PaletteKey: EnvironmentKey {
    static let defaultValue = Palette.fallbackDark
}

extension EnvironmentValues {
    var palette: Palette {
        get { self[PaletteKey.self] }
        set { self[PaletteKey.self] = newValue }
    }
}
