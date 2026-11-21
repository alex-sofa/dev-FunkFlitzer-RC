"""PlatformIO pre-script for the OTA environment: take the OTA password from src/secrets.h.

That way the password lives in one place (the git-ignored secrets.h) and is never typed on a command line or
committed in platformio.ini.
"""
import os
import re

Import("env")  # noqa: F821  (provided by PlatformIO)

secrets = os.path.join(env["PROJECT_SRC_DIR"], "secrets.h")  # noqa: F821
password = ""
if os.path.exists(secrets):
    with open(secrets, encoding="utf-8") as f:
        # first uncommented #define OTA_PASSWORD "..."
        m = re.search(r'^\s*#define\s+OTA_PASSWORD\s+"([^"]*)"', f.read(), re.MULTILINE)
        if m:
            password = m.group(1)

if env.subst("$UPLOAD_PROTOCOL") == "espota":  # noqa: F821
    if not password:
        print("ERROR: set OTA_PASSWORD in src/secrets.h (copy secrets.example.h) before using the OTA environment")
        env.Exit(1)  # noqa: F821
    env.Append(UPLOAD_FLAGS=["--auth=" + password])  # noqa: F821
