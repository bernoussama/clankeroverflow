// Answers label queries with go/parser. Protocol: see labels.py.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
)

type query struct{ File, Form, Name, Param string }

type source struct {
	text      []byte
	fset      *token.FileSet
	functions map[string][]*ast.FuncDecl
	values    map[string][]ast.Expr
	names     map[string]bool
}

func read(path string) (*source, error) {
	text, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	s := &source{text, token.NewFileSet(), map[string][]*ast.FuncDecl{}, map[string][]ast.Expr{}, map[string]bool{}}
	file, err := parser.ParseFile(s.fset, path, text, 0)
	if err != nil {
		return nil, err
	}
	for _, decl := range file.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			name := d.Name.Name
			if d.Recv != nil {
				name = receiver(d.Recv.List[0].Type) + "." + name
			} else {
				s.names[name] = true
				if d.Body != nil && len(d.Body.List) > 0 {
					last, ok := d.Body.List[len(d.Body.List)-1].(*ast.ReturnStmt)
					if ok && len(last.Results) > 0 {
						s.entries(name+"()", last.Results[0])
					}
				}
			}
			s.functions[name] = append(s.functions[name], d)
		case *ast.GenDecl:
			for _, spec := range d.Specs {
				switch v := spec.(type) {
				case *ast.TypeSpec:
					s.names[v.Name.Name] = true
				case *ast.ValueSpec:
					for i, n := range v.Names {
						s.names[n.Name] = true
						if i < len(v.Values) {
							s.values[n.Name] = append(s.values[n.Name], v.Values[i])
							s.entries(n.Name, v.Values[i])
						}
					}
				}
			}
		}
	}
	return s, nil
}

func (s *source) entries(name string, e ast.Expr) {
	if u, ok := e.(*ast.UnaryExpr); ok {
		e = u.X
	}
	lit, ok := e.(*ast.CompositeLit)
	if !ok {
		return
	}
	for _, el := range lit.Elts {
		if kv, ok := el.(*ast.KeyValueExpr); ok {
			if key, ok := kv.Key.(*ast.Ident); ok {
				full := name + "." + key.Name
				s.values[full] = append(s.values[full], kv.Value)
				s.entries(full, kv.Value)
			}
		}
	}
}

func receiver(t ast.Expr) string {
	switch v := t.(type) {
	case *ast.StarExpr:
		return receiver(v.X)
	case *ast.IndexExpr:
		return receiver(v.X)
	case *ast.IndexListExpr:
		return receiver(v.X)
	case *ast.Ident:
		return v.Name
	}
	return "?"
}

func answer(s *source, q query) any {
	switch q.Form {
	case "location":
		return s.names[q.Name]
	case "params":
		if len(s.functions[q.Name]) != 1 {
			return nil
		}
		names := []string{}
		for _, f := range s.functions[q.Name][0].Type.Params.List {
			for _, n := range f.Names {
				names = append(names, n.Name)
			}
		}
		return names
	case "constant", "entry":
		if len(s.values[q.Name]) != 1 {
			return nil
		}
		v := s.values[q.Name][0]
		return string(s.text[s.fset.Position(v.Pos()).Offset:s.fset.Position(v.End()).Offset])
	}
	return nil
}

func main() {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(nil, 1<<20)
	var last string
	var s *source
	var failed error
	for in.Scan() {
		var q query
		if err := json.Unmarshal(in.Bytes(), &q); err != nil {
			panic(err)
		}
		if q.File != last {
			s, failed = read(q.File)
			last = q.File
		}
		var out any = map[string]bool{"unparsed": true}
		if failed == nil {
			out = answer(s, q)
		}
		line, _ := json.Marshal(out)
		fmt.Println(string(line))
	}
}
