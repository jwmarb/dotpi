# probe-ownership — throwaway load-order/tool-ownership probe (Task 1, deleted by Task 15)

No-op by default: appends one line per pi boot to `/tmp/pi-probe-order.log`. Arming registers
sentinel tools — `PI_PROBE_ARMED=all` (all 12 contested names; **fatal co-registration** with the
npm packages, pi exits 1) or `PI_PROBE_ARMED=skip-package` (built-in names only; pi boots and
writes the winners map to `/tmp/pi-probe-tools.json`). Findings:
`docs/superpowers/notes/2026-12-12-remote-ownership-probe.md`.
