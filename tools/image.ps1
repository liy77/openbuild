# Images for the chat and the artifact viewer.
#   clipboard | file : saves a normalized copy and prints "ok|path" lines.
#   preview          : prints "size W H", then one line per terminal row with
#                      12 hex digits per cell (top pixel, bottom pixel).
param([string]$Action, [string]$Path = "", [string]$Out = "", [int]$Cols = 40, [int]$Rows = 12)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing, System.Windows.Forms

function Save-Copy([Drawing.Image]$image) {
    New-Item -ItemType Directory -Force -Path $Out | Out-Null
    # Providers shrink large images anyway: 1568 px is enough and stays small.
    $k = [Math]::Min(1.0, 1568.0 / [Math]::Max($image.Width, $image.Height))
    $w = [Math]::Max(1, [int]($image.Width * $k)); $h = [Math]::Max(1, [int]($image.Height * $k))
    $copy = New-Object Drawing.Bitmap $w, $h
    $g = [Drawing.Graphics]::FromImage($copy)
    $g.InterpolationMode = "HighQualityBicubic"
    $g.DrawImage($image, 0, 0, $w, $h)
    $g.Dispose()
    $name = Join-Path $Out ("image-" + (Get-Date -Format "yyyyMMdd-HHmmss-fff") + ".png")
    $copy.Save($name, [Drawing.Imaging.ImageFormat]::Png)
    if ((Get-Item -LiteralPath $name).Length -gt 3500000) {
        Remove-Item -LiteralPath $name
        $name = [IO.Path]::ChangeExtension($name, "jpg")
        $copy.Save($name, [Drawing.Imaging.ImageFormat]::Jpeg)
    }
    $copy.Dispose()
    "ok|$name"
}

function Open-Image([string]$file) {
    # From memory, so the file is not left locked.
    [Drawing.Image]::FromStream((New-Object IO.MemoryStream (, [IO.File]::ReadAllBytes($file))))
}

try {
    if ($Action -eq "clipboard") {
        $image = [Windows.Forms.Clipboard]::GetImage()
        if ($image) { Save-Copy $image; exit }
        $files = @([Windows.Forms.Clipboard]::GetFileDropList() | Where-Object { $_ -match '\.(png|jpe?g|gif|bmp)$' })
        if ($files.Count) { foreach ($f in $files) { Save-Copy (Open-Image $f) }; exit }
        "none"
    } elseif ($Action -eq "file") {
        Save-Copy (Open-Image $Path)
    } else {
        $image = Open-Image $Path
        $k = [Math]::Min($Cols / $image.Width, ($Rows * 2) / $image.Height)
        $w = [Math]::Max(1, [int][Math]::Round($image.Width * $k)); $h = [Math]::Max(2, [int][Math]::Round($image.Height * $k))
        if ($h % 2) { $h++ }
        $small = New-Object Drawing.Bitmap $w, $h
        $g = [Drawing.Graphics]::FromImage($small)
        $g.Clear([Drawing.Color]::FromArgb(16, 18, 32))
        $g.InterpolationMode = "HighQualityBicubic"
        $g.PixelOffsetMode = "HighQuality"
        $g.DrawImage($image, 0, 0, $w, $h)
        "size $($image.Width) $($image.Height)"
        for ($y = 0; $y -lt $h; $y += 2) {
            $line = New-Object Text.StringBuilder
            for ($x = 0; $x -lt $w; $x++) {
                foreach ($p in $small.GetPixel($x, $y), $small.GetPixel($x, $y + 1)) {
                    [void]$line.AppendFormat("{0:x2}{1:x2}{2:x2}", $p.R, $p.G, $p.B)
                }
            }
            $line.ToString()
        }
    }
} catch {
    "err|$($_.Exception.Message -replace '\s+', ' ')"
}
