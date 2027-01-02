# Voice input for OpenBuild with what Windows already has: nothing is downloaded.
#   -Mode windows  System.Speech dictation; prints the recognised text.
#   -Mode record   records a 16 kHz mono WAV into -Out (winmm).
# Prints READY when it is listening, then TEXT <base64 UTF-8> or ERROR <message>.
# A line (or the end) on stdin stops it. -Wave takes a file instead of the microphone.
param(
    [ValidateSet('windows', 'record')][string]$Mode = 'windows',
    [string]$Culture = 'en-US',
    [string]$Out = '',
    [string]$Wave = '',
    [int]$MaxSeconds = 120
)
$ErrorActionPreference = 'Stop'

function Send-Line([string]$text) {
    [Console]::Out.WriteLine($text)
    [Console]::Out.Flush()
}

$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput())
$script:stopLine = $null
function Wait-Stop([int]$ms) {
    if ($null -eq $script:stopLine) { $script:stopLine = $stdin.ReadLineAsync() }
    return $script:stopLine.Wait($ms)
}
$deadline = (Get-Date).AddSeconds($MaxSeconds)

try {
    if ($Mode -eq 'record') {
        if ($Wave) {
            Send-Line 'READY'
            while (-not (Wait-Stop 100) -and (Get-Date) -lt $deadline) { }
            Copy-Item -LiteralPath $Wave -Destination $Out -Force
        } else {
            Add-Type -Namespace OpenBuild -Name Mci -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("winmm.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern int mciSendString(string command, System.Text.StringBuilder result, int length, System.IntPtr callback);
'@
            function Send-Mci([string]$command) {
                $code = [OpenBuild.Mci]::mciSendString($command, $null, 0, [IntPtr]::Zero)
                if ($code -ne 0) { throw "microphone (MCI error $code)" }
            }
            Send-Mci 'open new type waveaudio alias ob'
            try {
                Send-Mci 'set ob bitspersample 16 channels 1 samplespersec 16000 bytespersec 32000 alignment 2'
                Send-Mci 'record ob'
                Send-Line 'READY'
                while (-not (Wait-Stop 100) -and (Get-Date) -lt $deadline) { }
                Send-Mci 'stop ob'
                Send-Mci ('save ob "' + $Out + '"')
            } finally {
                [void][OpenBuild.Mci]::mciSendString('close ob', $null, 0, [IntPtr]::Zero)
            }
        }
        Send-Line 'TEXT '
        exit 0
    }

    Add-Type -AssemblyName System.Speech
    $installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
    $info = $installed | Where-Object { $_.Culture.Name -eq $Culture } | Select-Object -First 1
    if (-not $info) {
        $have = ($installed | ForEach-Object { $_.Culture.Name }) -join ', '
        Send-Line "NORECOGNIZER $have"
        exit 0
    }
    $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($info)
    try {
        $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
        if ($Wave) { $engine.SetInputToWaveFile($Wave) } else { $engine.SetInputToDefaultAudioDevice() }
        # Without an action the events wait in the queue until they are read below.
        Register-ObjectEvent -InputObject $engine -EventName SpeechRecognized -SourceIdentifier ob.heard | Out-Null
        Register-ObjectEvent -InputObject $engine -EventName RecognizeCompleted -SourceIdentifier ob.end | Out-Null
        $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
        Send-Line 'READY'
        while (-not (Wait-Stop 100) -and (Get-Date) -lt $deadline) { }
        # A file ends by itself; a microphone is asked to finish the phrase in progress.
        if (-not $Wave) { $engine.RecognizeAsyncStop() }
        $null = Wait-Event -SourceIdentifier ob.end -Timeout 20
        $heard = @(Get-Event -SourceIdentifier ob.heard -ErrorAction SilentlyContinue | ForEach-Object { $_.SourceEventArgs.Result.Text })
        $text = ($heard -join ' ').Trim()
        Send-Line ('TEXT ' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($text)))
    } finally {
        $engine.Dispose()
    }
} catch {
    Send-Line ('ERROR ' + ($_.Exception.Message -replace '\s+', ' '))
    exit 1
}
