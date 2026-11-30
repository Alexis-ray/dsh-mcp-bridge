@echo off
cd /d D:\Files\Github\dsh-mcp-bridge
python gateway\server.py --settings config\gateway.settings.json >> config\logs\gateway.log 2>&1
