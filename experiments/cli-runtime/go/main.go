// Go client: version, help (catalog.json), status (net/http).
package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

func main() {
	home := os.Getenv("OMG_HOME")
	if len(os.Args) < 2 {
		os.Exit(2)
	}
	switch os.Args[1] {
	case "version":
		fmt.Println("omg 0.0.0")
	case "help":
		data, _ := os.ReadFile(filepath.Join(home, "catalog.json"))
		var catalog struct {
			Entries []struct {
				Command []string `json:"command"`
				Summary string   `json:"summary"`
			} `json:"entries"`
		}
		json.Unmarshal(data, &catalog)
		lines := make([]string, 0, len(catalog.Entries))
		for _, e := range catalog.Entries {
			lines = append(lines, fmt.Sprintf("  %-24s %s", strings.Join(e.Command, " "), e.Summary))
		}
		sort.Strings(lines)
		fmt.Printf("Usage: omg <command>\n\n%s\n", strings.Join(lines, "\n"))
	case "status":
		data, _ := os.ReadFile(filepath.Join(home, "endpoint.json"))
		var endpoint struct{ URL, Token string }
		json.Unmarshal(data, &endpoint)
		req, _ := http.NewRequest("POST", endpoint.URL+"/v1/call/status", strings.NewReader("{}"))
		req.Header.Set("Authorization", "Bearer "+endpoint.Token)
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			os.Exit(3)
		}
		defer res.Body.Close()
		var body struct {
			Result struct{ Text string } `json:"result"`
		}
		json.NewDecoder(res.Body).Decode(&body)
		fmt.Println(body.Result.Text)
	}
}
