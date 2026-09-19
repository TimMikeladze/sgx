package greeter

import "testing"

func TestGreet(t *testing.T) {
	if New().Greet("ada") != "hello, ada" {
		t.Fatal("greet")
	}
}
