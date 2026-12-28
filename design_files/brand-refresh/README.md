# Hero painting sources

Sources for the day and dusk paintings behind the sign-in page. The logo and
colors are in the [brand guide](../../docs/brand/BRANDING.md).

| Path | What it is |
|---|---|
| `paintings/` | The original day and dusk paintings (1600x900) that set the composition and palette |
| `production/` | The lossless masters the app's images are made from. [How they were made, and how to export them](production/README.md) |
| `tools/production.py` | Rebuilds and verifies the masters |
| `tools/hero-export/` | Encodes the masters into `web/hero-art/images/` |

The mocks and prototypes from the brand refresh
([Exh-od5a](../../.tickets/Exh-od5a.md)) were removed after it shipped. They are
in Git history before [Exh-vilj](../../.tickets/Exh-vilj.md).
