package main

import (
	"fmt"

	"example.com/mini/greeter"
)

func main() {
	fmt.Println(greeter.New().Greet("ada"))
}
