param(
  [int]$IntervalMs = 800,
  [int]$Width = 1280,
  [int]$Quality = 55,
  [switch]$Once
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$scale = 1.0
if ($Width -gt 0 -and $bounds.Width -gt $Width) { $scale = $Width / $bounds.Width }
$w = [int][Math]::Round($bounds.Width * $scale)
$h = [int][Math]::Round($bounds.Height * $scale)

$encoder = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
$encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$Quality)
$out = [Console]::OpenStandardOutput()

function Grab {
  $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
  $g.Dispose()

  if ($scale -lt 1.0) {
    $small = New-Object System.Drawing.Bitmap $w, $h
    $gs = [System.Drawing.Graphics]::FromImage($small)
    $gs.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $gs.DrawImage($bmp, 0, 0, $w, $h)
    $gs.Dispose()
    $bmp.Dispose()
    $bmp = $small
  }

  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, $encoder, $encParams)
  $bmp.Dispose()
  $b64 = [Convert]::ToBase64String($ms.ToArray())
  $ms.Dispose()
  return $b64
}

while ($true) {
  $b64 = Grab
  $bytes = [System.Text.Encoding]::ASCII.GetBytes($b64 + "`n")
  $out.Write($bytes, 0, $bytes.Length)
  $out.Flush()
  if ($Once) { break }
  Start-Sleep -Milliseconds $IntervalMs
}
