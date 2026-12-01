# Custom Pi Agent Overlay

Place custom-modified `pi` agent builds, extensions, skills, or patched entrypoints here.
Mounted into sandbox containers at `/opt/pi-custom:ro` (override host path via `PI_CUSTOM_AGENT_DIR`).
If `/opt/pi-custom/bin` exists, it is prepended to `PATH` inside the sandbox so custom `pi` overrides the base install.
