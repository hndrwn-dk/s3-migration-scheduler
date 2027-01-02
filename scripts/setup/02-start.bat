@echo off

REM S3 Migration Dashboard Startup Script

echo Starting S3 Migration Dashboard...

REM Check if MinIO client is available
mcli --version >nul 2>&1
if %ERRORLEVEL% neq 0 (
    echo Warning: MinIO client ^(mcli^) not found in PATH
    echo Migrations will not work without MinIO client installed
    echo Visit: https://github.com/pgsty/mc/releases
    echo.
)

REM Start the application
echo Dashboard will be available at: http://localhost:3000
echo API server will be available at: http://localhost:5000
echo.
echo Press Ctrl+C to stop the application
echo Using stable mode (no auto-restart during migrations)
echo.

call npm run dev:stable
pause