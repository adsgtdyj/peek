param(
    [Parameter(Mandatory=$true)][string]$OutPath,
    [int]$Width = 0,
    [int]$Height = 0,
    [int]$OffsetX = 0,
    [int]$OffsetY = 0
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$screen = [System.Windows.Forms.Screen]::PrimaryScreen
$b = $screen.Bounds

if ($Width -eq 0) { $Width = $b.Width }
if ($Height -eq 0) { $Height = $b.Height }

$bmp = New-Object System.Drawing.Bitmap($Width, $Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.X + $OffsetX, $b.Y + $OffsetY, 0, 0, (New-Object System.Drawing.Size($Width, $Height)))

$outDir = Split-Path -Parent $OutPath
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
$bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()

Write-Host "Saved: $OutPath ($Width x $Height)"
