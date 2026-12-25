package main

import (
	"fmt"
	"time"
)

func main() {
	start := time.Now()
	defer fmt.Println(
		"cost(ms):",
		time.Since(start).Milliseconds(),
	)

	time.Sleep(100 * time.Millisecond)
	fmt.Println("done")
}
