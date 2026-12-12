package main

import (
\t"fmt"
\t"time"
)

func main() {
\tstart := time.Now()
\tdefer fmt.Println(
\t\t"cost(ms):",
\t\ttime.Since(start).Milliseconds(),
\t)

\ttime.Sleep(100 * time.Millisecond)
\tfmt.Println("done")
}