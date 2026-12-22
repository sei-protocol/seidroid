Go {{goVersion}} is on `PATH` with this tree's module cache offline
(`GOPROXY=off`, `GOTOOLCHAIN=local`); if setup fails, bash will report it. Run
targeted package builds or tests (`go test ./pkg/... -run TestName`) rather
than whole-repo `./...` suites so commands finish well within the timeout.
