$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if (-not $gitCmd -and (Test-Path "C:\Program Files\Git\cmd\git.exe")) {
    $env:Path = "C:\Program Files\Git\cmd;$env:Path"
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
}
if (-not $gitCmd) {
    Write-Host "Git is not installed. Download Git for Windows from https://git-scm.com/downloads and re-run." -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "=== Yield Engine -> GitHub Code Backup ===" -ForegroundColor Cyan
Write-Host "Private data protection: your 'data/' folder, portfolio.db, backups, and CSVs stay local and are NEVER uploaded." -ForegroundColor DarkGray
Write-Host ""

if (-not (Test-Path (Join-Path $PSScriptRoot ".git"))) {
    git init -b main
}

$originUrl = ""
try {
    $originUrl = (git remote get-url origin 2>$null | Out-String).Trim()
} catch {
    $originUrl = ""
}

if (-not $originUrl) {
    Write-Host "No GitHub repository is linked yet. Follow these 3 quick steps:" -ForegroundColor Yellow
    Write-Host "  1. Open https://github.com/new in your browser (sign into GitHub)"
    Write-Host "  2. Repository name: yield-engine  |  Visibility: Private"
    Write-Host "     (Leave 'Add a README file' and '.gitignore' unchecked)"
    Write-Host "  3. Click 'Create repository', then copy the HTTPS URL shown (e.g. https://github.com/YOURNAME/yield-engine.git)"
    Write-Host ""
    while (-not $originUrl) {
        $inputUrl = (Read-Host "Paste your GitHub repository URL here").Trim()
        if ($inputUrl -match "^(https://github\.com/|git@github\.com:)[^\s]+$") {
            $originUrl = $inputUrl
        } else {
            Write-Host "Please enter a valid GitHub URL starting with https://github.com/ or git@github.com:" -ForegroundColor Red
        }
    }
    git remote add origin $originUrl
    Write-Host "Linked remote origin -> $originUrl" -ForegroundColor Green
}

$curName = (git config user.name 2>$null | Out-String).Trim()
$curEmail = (git config user.email 2>$null | Out-String).Trim()
if (-not $curName -or $curName -eq "Yield Engine" -or -not $curEmail -or $curEmail -eq "yield-engine@users.noreply.github.com") {
    $guessedUser = ""
    if ($originUrl -match "github\.com[:/]([^/]+)/") {
        $guessedUser = $Matches[1]
    }
    if ($guessedUser) {
        $enteredUser = (Read-Host "GitHub username for commit history (press Enter to use '$guessedUser')").Trim()
        if (-not $enteredUser) { $enteredUser = $guessedUser }
    } else {
        $enteredUser = (Read-Host "Enter your GitHub username for commit history").Trim()
    }
    if ($enteredUser) {
        git config user.name $enteredUser
        git config user.email "$enteredUser@users.noreply.github.com"
    }
}

git add -A

# Safety audit before committing or pushing
$stagedFiles = @(git diff --cached --name-only)
foreach ($f in $stagedFiles) {
    if ($f -match "^data/" -or $f -match "(?i)\.(db|db-wal|db-shm|sqlite|sqlite3|csv|pem|key|crt)$" -or $f -match "(?i)(^|/)\.env(\.|$)") {
        Write-Host "SAFETY ABORT: Sensitive file '$f' was staged! Unstaging and exiting." -ForegroundColor Red
        git reset HEAD -- $f | Out-Null
        exit 1
    }
}

$changes = (git status --porcelain | Out-String).Trim()
if ($changes) {
    $defaultMsg = "Backup Yield Engine $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
    $note = (Read-Host "Optional note for this backup (press Enter for '$defaultMsg')").Trim()
    if (-not $note) { $note = $defaultMsg }
    git commit -m $note
} else {
    Write-Host "No new code edits since the last commit; checking GitHub sync..." -ForegroundColor DarkGray
}

Write-Host ""
Write-Host "Pushing 'main' branch to GitHub (a browser sign-in window may open on first push)..." -ForegroundColor Cyan
git push -u origin main

if ($LASTEXITCODE -eq 0) {
    Write-Host ""
    Write-Host "Success! Your Yield Engine code is backed up at: $originUrl" -ForegroundColor Green
} else {
    Write-Host ""
    Write-Host "Push did not complete cleanly. Check your GitHub sign-in and try running backup_to_github.bat again." -ForegroundColor Yellow
    exit 1
}
