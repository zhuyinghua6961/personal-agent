package mailclient

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/mail"
	"net/textproto"
	"path"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/emersion/go-message"
	_ "github.com/emersion/go-message/charset"
	gomail "github.com/emersion/go-message/mail"
	"golang.org/x/net/html"
	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/korean"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
	"golang.org/x/text/transform"
)

func init() {
	message.CharsetReader = charsetReader
}

func charsetReader(charset string, input io.Reader) (io.Reader, error) {
	enc := lookupEncoding(charset)
	if enc == nil {
		return input, nil
	}
	return transform.NewReader(input, enc.NewDecoder()), nil
}

func lookupEncoding(charset string) encoding.Encoding {
	normalized := strings.ToLower(strings.TrimSpace(charset))
	normalized = strings.ReplaceAll(normalized, "_", "-")
	switch normalized {
	case "", "utf-8", "utf8", "us-ascii", "ascii":
		return nil
	case "gbk", "cp936", "ms936", "windows-936", "gb2312", "csgb2312", "gb-2312-80":
		return simplifiedchinese.GB18030
	case "gb18030":
		return simplifiedchinese.GB18030
	case "hz-gb-2312":
		return simplifiedchinese.HZGB2312
	case "big5", "csbig5", "big-5", "big5-hkscs":
		return traditionalchinese.Big5
	case "iso-8859-1", "latin1", "latin-1", "l1":
		return charmap.ISO8859_1
	case "windows-1252", "cp1252":
		return charmap.Windows1252
	case "shift-jis", "shift_jis", "sjis", "cp932":
		return japanese.ShiftJIS
	case "euc-jp":
		return japanese.EUCJP
	case "iso-2022-jp":
		return japanese.ISO2022JP
	case "euc-kr", "ks-c-5601-1987", "cp949":
		return korean.EUCKR
	default:
		return nil
	}
}

func newWordDecoder() *mime.WordDecoder {
	return &mime.WordDecoder{CharsetReader: charsetReader}
}

func decodeHeaderValue(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	dec := newWordDecoder()
	if decoded, err := dec.DecodeHeader(raw); err == nil {
		return sanitizeSingleLine(decoded)
	}
	return sanitizeSingleLine(raw)
}

func sanitizeSingleLine(s string) string {
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	return strings.TrimSpace(s)
}

func sanitizeFilename(name string, index int) string {
	name = decodeHeaderValue(name)
	name = strings.ReplaceAll(name, "\\", "/")
	name = strings.TrimSpace(path.Base(name))
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == '/' {
			return -1
		}
		return r
	}, name)
	if name == "" || name == "." || name == ".." {
		return fmt.Sprintf("attachment-%d.bin", index+1)
	}
	if len(name) > 200 {
		ext := path.Ext(name)
		base := strings.TrimSuffix(name, ext)
		if len(ext) > 20 {
			ext = ""
		}
		limit := 200 - len(ext)
		for len(base) > limit {
			_, size := utf8.DecodeLastRuneInString(base)
			if size <= 0 {
				break
			}
			base = base[:len(base)-size]
		}
		name = base + ext
	}
	return name
}

type ParsedAttachment struct {
	PartID      string `json:"partId"`
	Filename    string `json:"filename"`
	ContentType string `json:"contentType"`
	Size        int64  `json:"size"`
	Data        []byte `json:"-"`
	Truncated   bool   `json:"truncated,omitempty"`
}

type ParsedMIME struct {
	Subject     string
	From        string
	ReplyTo     string
	To          []string
	Cc          []string
	MessageID   string
	InReplyTo   string
	References  []string
	Date        time.Time
	TextBody    string
	Truncated   bool
	Attachments []ParsedAttachment
}

const (
	maxBodyReadBytes        = 2 << 20
	maxCleanedBodyRunes     = 24000
	defaultMaxAttachBytes   = 20 << 20
	maxAttachmentsPerEmail  = 12
)

func ParseMIME(raw []byte, includeAttachments bool, maxAttachmentBytes int64) (ParsedMIME, error) {
	if maxAttachmentBytes <= 0 {
		maxAttachmentBytes = defaultMaxAttachBytes
	}
	var out ParsedMIME
	mr, err := gomail.CreateReader(bytes.NewReader(raw))
	if err != nil {
		// Fallback for malformed headers/non-MIME plaintext.
		out.TextBody, out.Truncated = truncateRunes(strings.TrimSpace(string(raw)), maxCleanedBodyRunes)
		return out, nil
	}
	defer mr.Close()

	h := mr.Header
	if subject, err := h.Subject(); err == nil {
		out.Subject = sanitizeSingleLine(subject)
	} else {
		out.Subject = decodeHeaderValue(h.Get("Subject"))
	}
	if addrs, err := h.AddressList("From"); err == nil && len(addrs) > 0 {
		out.From = formatMailAddress(addrs[0])
	} else {
		out.From = decodeHeaderValue(h.Get("From"))
	}
	if addrs, err := h.AddressList("Reply-To"); err == nil && len(addrs) > 0 {
		out.ReplyTo = formatMailAddress(addrs[0])
	}
	if addrs, err := h.AddressList("To"); err == nil {
		for _, a := range addrs {
			out.To = append(out.To, formatMailAddress(a))
		}
	}
	if addrs, err := h.AddressList("Cc"); err == nil {
		for _, a := range addrs {
			out.Cc = append(out.Cc, formatMailAddress(a))
		}
	}
	if id, err := h.MessageID(); err == nil && id != "" {
		out.MessageID = "<" + strings.Trim(id, "<> ") + ">"
	} else if rawID := strings.TrimSpace(h.Get("Message-ID")); rawID != "" {
		out.MessageID = rawID
	}
	if inReply, err := h.MsgIDList("In-Reply-To"); err == nil && len(inReply) > 0 {
		out.InReplyTo = "<" + strings.Trim(inReply[0], "<> ") + ">"
	}
	if refs, err := h.MsgIDList("References"); err == nil {
		for _, ref := range refs {
			if trimmed := strings.Trim(ref, "<> "); trimmed != "" {
				out.References = append(out.References, "<"+trimmed+">")
			}
		}
	}
	if date, err := h.Date(); err == nil {
		out.Date = date.UTC()
	}

	var plainParts []string
	var htmlParts []string
	partIndex := 0
	for {
		p, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			break
		}
		partIndex++
		switch header := p.Header.(type) {
		case *gomail.InlineHeader:
			ct, _, _ := header.ContentType()
			ct = strings.ToLower(strings.TrimSpace(ct))
			disp, dispParams, _ := header.ContentDisposition()
			filename := ""
			if dispParams != nil {
				filename = dispParams["filename"]
			}
			if filename == "" {
				if _, ctParams, err := header.ContentType(); err == nil && ctParams != nil {
					filename = ctParams["name"]
				}
			}
			// Treat inline files with explicit filename and non-text media type as attachments too.
			if filename != "" && ct != "text/plain" && ct != "text/html" && disp != "inline" {
				if len(out.Attachments) < maxAttachmentsPerEmail {
					att := readAttachmentPart(p.Body, fmt.Sprintf("part-%d", partIndex), filename, ct, len(out.Attachments), includeAttachments, maxAttachmentBytes)
					out.Attachments = append(out.Attachments, att)
				}
				continue
			}
			if ct == "text/plain" || ct == "" {
				b, _ := io.ReadAll(io.LimitReader(p.Body, maxBodyReadBytes))
				if text := strings.TrimSpace(string(b)); text != "" {
					plainParts = append(plainParts, text)
				}
			} else if ct == "text/html" {
				b, _ := io.ReadAll(io.LimitReader(p.Body, maxBodyReadBytes))
				if text := cleanHTMLToText(string(b)); text != "" {
					htmlParts = append(htmlParts, text)
				}
			} else if filename != "" && len(out.Attachments) < maxAttachmentsPerEmail {
				att := readAttachmentPart(p.Body, fmt.Sprintf("part-%d", partIndex), filename, ct, len(out.Attachments), includeAttachments, maxAttachmentBytes)
				out.Attachments = append(out.Attachments, att)
			}
		case *gomail.AttachmentHeader:
			if len(out.Attachments) >= maxAttachmentsPerEmail {
				continue
			}
			filename, _ := header.Filename()
			ct, _, _ := header.ContentType()
			ct = strings.ToLower(strings.TrimSpace(ct))
			if ct == "" {
				ct = "application/octet-stream"
			}
			att := readAttachmentPart(p.Body, fmt.Sprintf("part-%d", partIndex), filename, ct, len(out.Attachments), includeAttachments, maxAttachmentBytes)
			out.Attachments = append(out.Attachments, att)
		}
	}

	combined := strings.TrimSpace(strings.Join(plainParts, "\n\n"))
	if combined == "" {
		combined = strings.TrimSpace(strings.Join(htmlParts, "\n\n"))
	}
	out.TextBody, out.Truncated = truncateRunes(combined, maxCleanedBodyRunes)
	return out, nil
}

func readAttachmentPart(r io.Reader, partID, filename, contentType string, index int, includeData bool, maxBytes int64) ParsedAttachment {
	att := ParsedAttachment{
		PartID:      partID,
		Filename:    sanitizeFilename(filename, index),
		ContentType: contentType,
	}
	if !includeData {
		n, _ := io.Copy(io.Discard, io.LimitReader(r, maxBytes+1))
		att.Size = n
		if n > maxBytes {
			att.Truncated = true
		}
		return att
	}
	data, _ := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if int64(len(data)) > maxBytes {
		att.Truncated = true
		att.Size = int64(len(data))
		return att
	}
	att.Size = int64(len(data))
	att.Data = data
	return att
}

func formatMailAddress(a *gomail.Address) string {
	if a == nil {
		return ""
	}
	name := sanitizeSingleLine(a.Name)
	addr := strings.TrimSpace(a.Address)
	if name == "" {
		return addr
	}
	if addr == "" {
		return name
	}
	return fmt.Sprintf("%s <%s>", name, addr)
}

func cleanHTMLToText(rawHTML string) string {
	doc, err := html.Parse(strings.NewReader(rawHTML))
	if err != nil {
		return strings.TrimSpace(rawHTML)
	}
	var b strings.Builder
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode {
			tag := strings.ToLower(n.Data)
			if tag == "script" || tag == "style" || tag == "head" || tag == "noscript" || tag == "title" {
				return
			}
			switch tag {
			case "br":
				b.WriteByte('\n')
				return
			case "p", "div", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "section", "article":
				if b.Len() > 0 {
					b.WriteByte('\n')
				}
			}
		}
		if n.Type == html.TextNode {
			text := strings.ReplaceAll(n.Data, "\u00a0", " ")
			if strings.TrimSpace(text) != "" {
				b.WriteString(strings.TrimSpace(text))
				b.WriteByte(' ')
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
		if n.Type == html.ElementNode {
			switch strings.ToLower(n.Data) {
			case "p", "div", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote":
				b.WriteByte('\n')
			}
		}
	}
	walk(doc)
	lines := strings.Split(b.String(), "\n")
	cleaned := make([]string, 0, len(lines))
	emptyRun := 0
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			emptyRun++
			if emptyRun <= 1 && len(cleaned) > 0 {
				cleaned = append(cleaned, "")
			}
			continue
		}
		emptyRun = 0
		cleaned = append(cleaned, trimmed)
	}
	return strings.TrimSpace(strings.Join(cleaned, "\n"))
}

func truncateRunes(s string, maxRunes int) (string, bool) {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s, false
	}
	count := 0
	for idx := range s {
		if count == maxRunes {
			return s[:idx], true
		}
		count++
	}
	return s, false
}

type OutgoingAttachment struct {
	Filename    string
	ContentType string
	Data        []byte
}

type OutgoingMessage struct {
	From        string
	FromName    string
	To          []string
	Cc          []string
	Bcc         []string
	Subject     string
	Body        string
	InReplyTo   string
	References  []string
	Attachments []OutgoingAttachment
}

func generateMessageID(fromEmail string) string {
	domain := "personal-agent.local"
	if _, d, ok := strings.Cut(fromEmail, "@"); ok && d != "" {
		domain = d
	}
	var buf [12]byte
	_, _ = rand.Read(buf[:])
	return fmt.Sprintf("<%d.%s@%s>", time.Now().UTC().UnixNano(), hex.EncodeToString(buf[:]), domain)
}

func BuildOutgoingMIME(msg OutgoingMessage) (raw []byte, messageID string, err error) {
	from := NormalizeEmail(msg.From)
	if from == "" {
		return nil, "", fmt.Errorf("invalid from address")
	}
	messageID = generateMessageID(from)
	var out bytes.Buffer

	writeHeader := func(key, value string) {
		out.WriteString(key)
		out.WriteString(": ")
		out.WriteString(value)
		out.WriteString("\r\n")
	}

	if strings.TrimSpace(msg.FromName) != "" {
		addr := mail.Address{Name: sanitizeSingleLine(msg.FromName), Address: from}
		writeHeader("From", addr.String())
	} else {
		writeHeader("From", from)
	}
	if len(msg.To) > 0 {
		writeHeader("To", strings.Join(msg.To, ", "))
	}
	if len(msg.Cc) > 0 {
		writeHeader("Cc", strings.Join(msg.Cc, ", "))
	}
	writeHeader("Subject", mime.QEncoding.Encode("UTF-8", sanitizeSingleLine(msg.Subject)))
	writeHeader("Date", time.Now().UTC().Format(time.RFC1123Z))
	writeHeader("Message-ID", messageID)
	if inReply := sanitizeSingleLine(msg.InReplyTo); inReply != "" {
		writeHeader("In-Reply-To", inReply)
	}
	if len(msg.References) > 0 {
		cleanRefs := make([]string, 0, len(msg.References))
		for _, r := range msg.References {
			if c := sanitizeSingleLine(r); c != "" {
				cleanRefs = append(cleanRefs, c)
			}
		}
		if len(cleanRefs) > 0 {
			writeHeader("References", strings.Join(cleanRefs, " "))
		}
	}
	writeHeader("MIME-Version", "1.0")

	body := strings.ReplaceAll(strings.ReplaceAll(msg.Body, "\r\n", "\n"), "\r", "\n")
	body = strings.ReplaceAll(body, "\n", "\r\n")

	if len(msg.Attachments) == 0 {
		writeHeader("Content-Type", "text/plain; charset=UTF-8")
		writeHeader("Content-Transfer-Encoding", "base64")
		out.WriteString("\r\n")
		writeBase64Lines(&out, []byte(body))
		return out.Bytes(), messageID, nil
	}

	mw := multipart.NewWriter(&out)
	writeHeader("Content-Type", fmt.Sprintf("multipart/mixed; boundary=%q", mw.Boundary()))
	out.WriteString("\r\n")

	textPart, err := mw.CreatePart(textproto.MIMEHeader{
		"Content-Type":              {"text/plain; charset=UTF-8"},
		"Content-Transfer-Encoding": {"base64"},
	})
	if err != nil {
		return nil, "", err
	}
	writeBase64Lines(textPart, []byte(body))

	for i, att := range msg.Attachments {
		name := sanitizeFilename(att.Filename, i)
		ct := strings.TrimSpace(att.ContentType)
		if ct == "" {
			ct = "application/octet-stream"
		}
		encodedName := mime.QEncoding.Encode("UTF-8", name)
		part, err := mw.CreatePart(textproto.MIMEHeader{
			"Content-Type":              {fmt.Sprintf("%s; name=%q", ct, encodedName)},
			"Content-Transfer-Encoding": {"base64"},
			"Content-Disposition":       {mime.FormatMediaType("attachment", map[string]string{"filename": name})},
		})
		if err != nil {
			return nil, "", err
		}
		writeBase64Lines(part, att.Data)
	}
	if err := mw.Close(); err != nil {
		return nil, "", err
	}
	return out.Bytes(), messageID, nil
}

func writeBase64Lines(w io.Writer, data []byte) {
	encoded := base64.StdEncoding.EncodeToString(data)
	const lineLen = 76
	for len(encoded) > lineLen {
		_, _ = io.WriteString(w, encoded[:lineLen]+"\r\n")
		encoded = encoded[lineLen:]
	}
	if len(encoded) > 0 {
		_, _ = io.WriteString(w, encoded+"\r\n")
	}
}
