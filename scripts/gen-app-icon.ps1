# Draws assets/logo.svg into assets/openbuild.ico (PNG entries, 16 to 256 px).
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName PresentationCore, WindowsBase
$root = Split-Path -Parent $PSScriptRoot
[xml]$svg = Get-Content -Raw -LiteralPath "$root\assets\logo.svg"

function New-Png([int]$size) {
    $visual = New-Object Windows.Media.DrawingVisual
    $dc = $visual.RenderOpen()
    $k = $size / 1000.0
    $dc.PushTransform((New-Object Windows.Media.ScaleTransform $k, $k))
    $dark = New-Object Windows.Media.SolidColorBrush ([Windows.Media.Color]::FromRgb(16, 18, 32))
    $dc.DrawRoundedRectangle($dark, $null, (New-Object Windows.Rect 0, 0, 1000, 1000), 200, 200)
    $from = [Windows.Media.Color]::FromRgb(0x7c, 0x5c, 0xff)
    $to = [Windows.Media.Color]::FromRgb(0x22, 0xd3, 0xee)
    $brush = New-Object Windows.Media.LinearGradientBrush $from, $to, (New-Object Windows.Point 0, 1000), (New-Object Windows.Point 1000, 0)
    $brush.MappingMode = "Absolute"
    # The mark keeps a margin inside the tile.
    $dc.PushTransform((New-Object Windows.Media.ScaleTransform 0.82, 0.82, 500, 500))
    foreach ($path in $svg.svg.g.path) {
        $dc.DrawGeometry($brush, $null, [Windows.Media.Geometry]::Parse($path.d))
    }
    $dc.Close()
    $bitmap = New-Object Windows.Media.Imaging.RenderTargetBitmap $size, $size, 96, 96, ([Windows.Media.PixelFormats]::Pbgra32)
    $bitmap.Render($visual)
    $encoder = New-Object Windows.Media.Imaging.PngBitmapEncoder
    $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
    $stream = New-Object IO.MemoryStream
    $encoder.Save($stream)
    , $stream.ToArray()
}

$sizes = 16, 24, 32, 48, 64, 128, 256
$images = @($sizes | ForEach-Object { , (New-Png $_) })
$out = New-Object IO.MemoryStream
$w = New-Object IO.BinaryWriter $out
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $side = [byte]($sizes[$i] % 256)
    $w.Write($side); $w.Write($side); $w.Write([byte]0); $w.Write([byte]0)
    $w.Write([uint16]1); $w.Write([uint16]32)
    $w.Write([uint32]$images[$i].Length); $w.Write([uint32]$offset)
    $offset += $images[$i].Length
}
foreach ($png in $images) { $w.Write([byte[]]$png) }
[IO.File]::WriteAllBytes("$root\assets\openbuild.ico", $out.ToArray())
[IO.File]::WriteAllBytes("$root\assets\openbuild.png", $images[-1])
