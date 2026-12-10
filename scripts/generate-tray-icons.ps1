# Generates the companion tray icons from resources/opencode.svg — the SAME
# glyph the extension uses in VS Code, so the tray mark and the editor mark are
# literally the same artwork (no separate app-plate rendering to drift).
#
# The SVG uses `currentColor`, which has no fixed value outside a browser, so
# the glyph is drawn here in the tray colours that read on both Windows taskbar
# themes. Two-tone output, emitted at every size Windows/macOS/Linux select:
#
#   tray.ico      16/20/24/32/48/64 — Windows (light + dark variants chosen at
#                                     runtime is NOT possible via one ICO, so
#                                     the ICO uses the light-on-dark mark)
#   tray.png      32x32  — macOS / Linux menu bar (white mark, tints per OS theme)
#   tray@2x.png   64x64  — HiDPI
#
# Windows taskbar is dark by default (and the tray sits on the taskbar, not on
# an arbitrary app background), so a white mark is the correct default. macOS
# template images are typically pure black+alpha; Linux trays vary. White with
# alpha is the safest single choice and is what the VS Code glyph looks like in
# the dark theme.
#
# The glyph geometry below is transcribed from resources/opencode.svg (24x24
# viewBox) and must be kept in sync with it — it is the single source of truth.
#
# Run from the repo root: powershell -NoProfile -File scripts/generate-tray-icons.ps1
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$outDir = 'resources/tray'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

# --- glyph geometry (from resources/opencode.svg, 24x24 viewBox) ---------------
# path  M7.2 5.4 L14.6 12 L7.2 18.6   stroke 1.9, round caps/joins
# rect  x16.4 y6 w2.2 h12 rx1.1        fill
$STROKE = 1.9
$CHEVRON = @(
    @{ X = 7.2;  Y = 5.4 },
    @{ X = 14.6; Y = 12.0 },
    @{ X = 7.2;  Y = 18.6 }
)
$CARET = @{ X = 16.4; Y = 6.0; W = 2.2; H = 12.0; R = 1.1 }

# Render colours: the mark as it appears in VS Code's dark theme, which is the
# theme both this extension's sidebar and the Windows taskbar default to.
$MARK = [System.Drawing.Color]::FromArgb(255, 0xE6, 0xE6, 0xEC)

function New-Glyph([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.Clear([System.Drawing.Color]::Transparent)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality

    # Map the 24-unit viewBox onto the icon with a small inset so round caps and
    # the caret's rounded ends never clip at the bitmap edge.
    $scale = $size / 24.0
    $g.ScaleTransform($scale, $scale)

    $pen = New-Object System.Drawing.Pen($MARK, $STROKE)
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $pts = $CHEVRON | ForEach-Object { New-Object System.Drawing.PointF($_.X, $_.Y) }
    $g.DrawLines($pen, $pts)
    $pen.Dispose()

    $brush = New-Object System.Drawing.SolidBrush($MARK)
    $r = $CARET.R
    $x = $CARET.X; $y = $CARET.Y; $w = $CARET.W; $h = $CARET.H
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    # Rounded rect: four arcs joined by edges (GDI+ has no rounded-rect primitive).
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    $g.FillPath($brush, $path)
    $path.Dispose()
    $brush.Dispose()

    $g.Dispose()
    return $bmp
}

# --- PNG variants -------------------------------------------------------------
foreach ($v in @(@{ N = 'tray.png'; S = 32 }, @{ N = 'tray@2x.png'; S = 64 })) {
    $bmp = New-Glyph $v.S
    $bmp.Save((Join-Path $outDir $v.N), [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Write-Output "wrote $outDir/$($v.N) ($($v.S)px)"
}

# --- Multi-size ICO -----------------------------------------------------------
# PNG-compressed entries (Vista+): lossless, so the antialiased stroke stays
# clean at 16px where a paletted BMP would band badly.
$sizes = 16, 20, 24, 32, 48, 64
$entries = @()
foreach ($s in $sizes) {
    $bmp = New-Glyph $s
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $entries += , @{ Size = $s; Data = $ms.ToArray() }
    $ms.Dispose()
    $bmp.Dispose()
}

$ico = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ico)
$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]$entries.Count)
$offset = 6 + (16 * $entries.Count)
foreach ($e in $entries) {
    $dim = if ($e.Size -ge 256) { 0 } else { $e.Size }
    $bw.Write([Byte]$dim)
    $bw.Write([Byte]$dim)
    $bw.Write([Byte]0)
    $bw.Write([Byte]0)
    $bw.Write([UInt16]1)
    $bw.Write([UInt16]32)
    $bw.Write([UInt32]$e.Data.Length)
    $bw.Write([UInt32]$offset)
    $offset += $e.Data.Length
}
foreach ($e in $entries) { $bw.Write($e.Data) }
$bw.Flush()
[System.IO.File]::WriteAllBytes((Join-Path (Get-Location) "$outDir/tray.ico"), $ico.ToArray())
$bw.Dispose(); $ico.Dispose()
Write-Output "wrote $outDir/tray.ico ($($sizes -join '/')px)"
Write-Output 'tray icons generated'
