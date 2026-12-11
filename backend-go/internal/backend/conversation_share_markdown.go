package backend

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"strings"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/renderer"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
	"golang.org/x/net/html"
)

const maxShareTableCells = 20_000

var (
	shareTableBudgetKey = parser.NewContextKey()
	tableTransformer    = extension.NewTableParagraphTransformer()
	shareMarkdown       = goldmark.New(
		goldmark.WithExtensions(extension.Strikethrough, extension.TaskList),
		goldmark.WithParserOptions(
			parser.WithParagraphTransformers(util.Prioritized(shareTableTransformer{}, 200)),
			parser.WithASTTransformers(util.Prioritized(extension.NewTableASTTransformer(), 0)),
		),
		goldmark.WithRendererOptions(renderer.WithNodeRenderers(util.Prioritized(extension.NewTableHTMLRenderer(), 500))),
	)
)

type shareTableTransformer struct{}

func (shareTableTransformer) Transform(node *ast.Paragraph, reader text.Reader, ctx parser.Context) {
	remaining := ctx.Get(shareTableBudgetKey).(*int)
	if *remaining < 0 {
		return
	}
	lines := node.Lines()
	source := reader.Source()
	for i := 1; i < lines.Len(); i++ {
		segment := lines.At(i)
		delimiter := segment.Value(source)
		if !couldBeTableDelimiter(delimiter) {
			continue
		}
		columns := bytes.Count(delimiter, []byte("|")) + 1
		rows := lines.Len() - i
		headerSegment := lines.At(i - 1)
		headerCells := bytes.Count(headerSegment.Value(source), []byte("|")) + 1
		// Bound both the header and the padded data rows before Goldmark allocates cells.
		if headerCells > *remaining || columns > (*remaining-headerCells)/rows {
			*remaining = -1
			return
		}
		*remaining -= headerCells + columns*rows
	}
	tableTransformer.Transform(node, reader, ctx)
}

func couldBeTableDelimiter(line []byte) bool {
	dash := false
	for _, b := range line {
		if b == '-' {
			dash = true
		} else if b != '|' && b != ':' && !util.IsSpace(b) {
			return false
		}
	}
	return dash
}

// Only structural tags can enter a stored snapshot. Text is escaped anew and
// every attribute is discarded, including link destinations and image sources.
func renderSharedMarkdown(source string, remainingCells *int) (string, error) {
	ctx := parser.NewContext()
	ctx.Set(shareTableBudgetKey, remainingCells)
	raw := []byte(source)
	doc := shareMarkdown.Parser().Parse(text.NewReader(raw), parser.WithContext(ctx))
	if *remainingCells < 0 {
		return "", shareTooLarge
	}
	var rendered bytes.Buffer
	if err := shareMarkdown.Renderer().Render(&rendered, raw, doc); err != nil {
		return "", err
	}
	var safe strings.Builder
	tokens := html.NewTokenizer(&rendered)
	for {
		switch tokens.Next() {
		case html.ErrorToken:
			if errors.Is(tokens.Err(), io.EOF) {
				return safe.String(), nil
			}
			return "", tokens.Err()
		case html.TextToken:
			safe.WriteString(html.EscapeString(string(tokens.Text())))
		case html.StartTagToken, html.SelfClosingTagToken:
			token := tokens.Token()
			if token.Data == "img" {
				for _, attr := range token.Attr {
					if attr.Key == "alt" {
						safe.WriteString(html.EscapeString(attr.Val))
					}
				}
			} else if token.Data == "input" {
				mark := "☐ "
				for _, attr := range token.Attr {
					if attr.Key == "checked" {
						mark = "☑ "
					}
				}
				safe.WriteString(mark)
			} else if sharedTag(token.Data) {
				fmt.Fprintf(&safe, "<%s>", token.Data)
			}
		case html.EndTagToken:
			token := tokens.Token()
			if sharedTag(token.Data) {
				fmt.Fprintf(&safe, "</%s>", token.Data)
			}
		}
	}
}

func sharedTag(tag string) bool {
	return oneOf(tag, "p", "br", "hr", "pre", "code", "blockquote", "em", "strong", "del",
		"ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td")
}
