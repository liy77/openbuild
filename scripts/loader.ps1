# The space scene shown in the terminal while OpenBuild starts. ASCII only.
# Start-OpenBuildLoader draws from a second runspace, so the launcher never waits
# for the animation; Stop-OpenBuildLoader clears it before the app takes over.

$script:OpenBuildLoaderScript = {
    param($state)
    $e = [string][char]27
    $up = [string][char]0x2580
    $low = [string][char]0x2584
    $w = 28
    $h = 16
    $random = New-Object System.Random 7
    $stars = @{}
    for ($i = 0; $i -lt 16; $i++) { $stars["$($random.Next($w)),$($random.Next($h))"] = $i }
    $frame = 0
    [Console]::Write("$e[?25l")
    while (-not $state.Stop) {
        $dots = New-Object 'int[]' ($w * $h)
        for ($y = 0; $y -lt $h; $y++) {
            $dy = 2 * $y + 1 - $h
            for ($x = 0; $x -lt $w; $x++) {
                $dx = 2 * $x + 1 - $w
                $color = -1
                # A ringed planet: the ring passes behind and then in front of it.
                $tilt = $dy + $dx / 4
                $ring = [Math]::Sqrt($dx * $dx + $tilt * $tilt * 12)
                $body = ($dx * $dx + $dy * $dy) -le 64
                if ($ring -ge 12 -and $ring -le 22 -and (-not $body -or $tilt -gt 0)) {
                    $spark = ([int]([Math]::Atan2($tilt * 3, $dx) * 6) + $frame) % 9
                    if ($spark -eq 0) { $color = 0xFFF0CD } elseif ($ring -lt 17) { $color = 0xC4A67A } else { $color = 0x8C7650 }
                } elseif ($body) {
                    $light = [Math]::Max(35, 80 - ($dx * 3 + $dy * 2))
                    $stripe = [int](14 * [Math]::Sin($dy * 0.7 + $frame * 0.15))
                    $r = [Math]::Min(255, [int]((215 + $stripe) * $light / 90))
                    $g = [Math]::Min(255, [int]((168 + $stripe) * $light / 90))
                    $b = [Math]::Min(255, [int](112 * $light / 90))
                    $color = $r * 65536 + $g * 256 + $b
                } elseif ($stars.ContainsKey("$x,$y")) {
                    $glow = 80 + [int](70 * (1 + [Math]::Sin(($frame + $stars["$x,$y"] * 5) * 0.4)))
                    $color = $glow * 65536 + $glow * 256 + [Math]::Min(255, $glow + 30)
                }
                $dots[$y * $w + $x] = $color
            }
        }
        $out = New-Object System.Text.StringBuilder
        for ($y = 0; $y -lt $h; $y += 2) {
            [void]$out.Append("`r  ")
            for ($x = 0; $x -lt $w; $x++) {
                $top = $dots[$y * $w + $x]
                $bottom = $dots[($y + 1) * $w + $x]
                if ($top -lt 0 -and $bottom -lt 0) { [void]$out.Append("$e[0m ") }
                elseif ($top -lt 0) { [void]$out.Append("$e[0;38;2;$($bottom -shr 16);$(($bottom -shr 8) -band 255);$($bottom -band 255)m$low") }
                else {
                    $back = if ($bottom -lt 0) { "49" } else { "48;2;$($bottom -shr 16);$(($bottom -shr 8) -band 255);$($bottom -band 255)" }
                    [void]$out.Append("$e[0;38;2;$($top -shr 16);$(($top -shr 8) -band 255);$($top -band 255);${back}m$up")
                }
            }
            [void]$out.Append("$e[0m`n")
        }
        $text = "Opening OpenBuild"
        [void]$out.Append("`r  $e[36m$text$e[0m  $($state.Step) $($state.Percent)%$e[K")
        # Back to the first line of the scene for the next frame.
        [Console]::Write($out.ToString() + "`r$e[$($h / 2)A")
        $frame++
        Start-Sleep -Milliseconds 60
    }
}

function Start-OpenBuildLoader {
    # Without colors (redirected output or an old console) the plain line stays.
    if ([Console]::IsOutputRedirected -or -not $Host.UI.SupportsVirtualTerminal) {
        Write-Host "Opening OpenBuild..."
        return $null
    }
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $state = [hashtable]::Synchronized(@{ Stop = $false; Step = "starting"; Percent = 0 })
    $shell = [powershell]::Create()
    [void]$shell.AddScript($script:OpenBuildLoaderScript.ToString()).AddArgument($state)
    return @{ State = $state; Shell = $shell; Job = $shell.BeginInvoke() }
}

function Set-OpenBuildLoader($loader, [string]$step, [int]$percent) {
    if ($loader) { $loader.State.Step = $step; $loader.State.Percent = $percent }
}

function Stop-OpenBuildLoader($loader) {
    if (-not $loader) { return }
    $loader.State.Stop = $true
    [void]$loader.Shell.EndInvoke($loader.Job)
    $loader.Shell.Dispose()
    $e = [string][char]27
    [Console]::Write("$e[0J$e[?25h")
}
