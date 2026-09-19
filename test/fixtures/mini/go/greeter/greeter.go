package greeter

// Greeter builds greetings.
type Greeter struct {
	Prefix string
}

// Speaker is anything that can greet.
type Speaker interface {
	Greet(name string) string
}

// New returns a Greeter with the default prefix.
func New() *Greeter {
	return &Greeter{Prefix: "hello"}
}

// Greet returns a greeting for name.
func (g *Greeter) Greet(name string) string {
	if name == "" {
		return g.Prefix
	}
	return g.Prefix + ", " + name
}
