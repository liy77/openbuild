# Puts an .ico inside a Windows executable.
param([Parameter(Mandatory)][string]$Exe, [Parameter(Mandatory)][string]$Ico)
$ErrorActionPreference = "Stop"
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Res {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr BeginUpdateResource(string file, bool deleteExisting);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool UpdateResource(IntPtr h, IntPtr type, IntPtr name, ushort lang, byte[] data, int size);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool EndUpdateResource(IntPtr h, bool discard);
}
'@
$Exe = (Resolve-Path -LiteralPath $Exe).Path
$icon = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $Ico).Path)
$bytes = [IO.File]::ReadAllBytes($Exe)

# Windows rewrites the sections only; data appended after the last one is put back.
$pe = [BitConverter]::ToInt32($bytes, 0x3c)
$count = [BitConverter]::ToUInt16($bytes, $pe + 6)
$table = $pe + 24 + [BitConverter]::ToUInt16($bytes, $pe + 20)
$end = 0
for ($i = 0; $i -lt $count; $i++) {
    $at = $table + 40 * $i
    $stop = [BitConverter]::ToInt32($bytes, $at + 16) + [BitConverter]::ToInt32($bytes, $at + 20)
    if ($stop -gt $end) { $end = $stop }
}
$extra = $bytes.Length - $end

$h = [Res]::BeginUpdateResource($Exe, $false)
if ($h -eq [IntPtr]::Zero) { throw "BeginUpdateResource failed" }
$n = [BitConverter]::ToUInt16($icon, 4)
$group = New-Object IO.MemoryStream
$w = New-Object IO.BinaryWriter $group
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$n)
for ($i = 0; $i -lt $n; $i++) {
    $entry = 6 + 16 * $i
    $size = [BitConverter]::ToInt32($icon, $entry + 8)
    $data = New-Object byte[] $size
    [Array]::Copy($icon, [BitConverter]::ToInt32($icon, $entry + 12), $data, 0, $size)
    if (-not [Res]::UpdateResource($h, [IntPtr]3, [IntPtr]($i + 1), 0, $data, $size)) { throw "icon $i failed" }
    $w.Write($icon, $entry, 12); $w.Write([uint16]($i + 1))
}
$bytesGroup = $group.ToArray()
if (-not [Res]::UpdateResource($h, [IntPtr]14, [IntPtr]1, 0, $bytesGroup, $bytesGroup.Length)) { throw "icon group failed" }
if (-not [Res]::EndUpdateResource($h, $false)) { throw "EndUpdateResource failed" }

if ($extra -gt 0) {
    $now = [IO.File]::ReadAllBytes($Exe)
    $tail = New-Object byte[] $extra
    [Array]::Copy($bytes, $end, $tail, 0, $extra)
    $have = $now.Length -ge $extra -and [Linq.Enumerable]::SequenceEqual([byte[]]$tail, [byte[]]$now[($now.Length - $extra)..($now.Length - 1)])
    if (-not $have) {
        $file = [IO.File]::Open($Exe, "Append")
        $file.Write($tail, 0, $extra); $file.Close()
    }
}

# A Mikasa dynamic program records where its code starts (the .mika section) in
# a trailer: offset, code length, data length, kind, SHA-256, "MIKADYN1".
# The new resources push that section, so the trailer has to follow it.
function Get-SectionStart([byte[]]$image, [string]$name) {
    $pe = [BitConverter]::ToInt32($image, 0x3c)
    $table = $pe + 24 + [BitConverter]::ToUInt16($image, $pe + 20)
    for ($i = 0; $i -lt [BitConverter]::ToUInt16($image, $pe + 6); $i++) {
        $at = $table + 40 * $i
        if ([Text.Encoding]::ASCII.GetString($image, $at, 8).TrimEnd([char]0) -eq $name) { return [BitConverter]::ToInt32($image, $at + 20) }
    }
    return -1
}
$now = [IO.File]::ReadAllBytes($Exe)
$len = $now.Length
if ([Text.Encoding]::ASCII.GetString($now, $len - 8, 8) -eq "MIKADYN1") {
    $trailer = $len - 72
    $offset = [BitConverter]::ToInt64($now, $trailer)
    $codeLen = [BitConverter]::ToInt64($now, $trailer + 8)
    $metaLen = [BitConverter]::ToInt64($now, $trailer + 16)
    $before = Get-SectionStart $bytes ".mika"
    # A launcher (kind 3) is read from the end of the file: nothing to move.
    $kind = [BitConverter]::ToInt64($now, $trailer + 24)
    if ($kind -eq 3) { return }
    if ($offset -eq $before) {
        $moved = [long](Get-SectionStart $now ".mika")
        [Array]::Copy([BitConverter]::GetBytes($moved), 0, $now, $trailer, 8)
        $hashed = New-Object IO.MemoryStream
        $hashed.Write($now, [int]$moved, [int]$codeLen)
        $hashed.Write($now, [int]($trailer - $metaLen), [int]$metaLen)
        $hashed.Write($now, $trailer, 32)
        $sha = [Security.Cryptography.SHA256]::Create().ComputeHash($hashed.ToArray())
        [Array]::Copy($sha, 0, $now, $trailer + 32, 32)
        [IO.File]::WriteAllBytes($Exe, $now)
    } elseif ($offset -ne (Get-SectionStart $now ".mika")) {
        throw "cannot place the icon: unexpected program layout"
    }
}
