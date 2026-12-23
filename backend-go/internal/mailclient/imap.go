package mailclient

import (
	"context"
	"errors"
	"fmt"
	"net"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

type Folder struct {
	Name       string   `json:"name"`
	Role       string   `json:"role,omitempty"`
	Attributes []string `json:"attributes,omitempty"`
}

type MessageSummary struct {
	UIDValidity     uint32    `json:"-"`
	UID             uint32    `json:"uid"`
	Folder          string    `json:"folder"`
	Subject         string    `json:"subject"`
	From            string    `json:"from"`
	To              []string  `json:"to,omitempty"`
	Date            time.Time `json:"date"`
	Seen            bool      `json:"seen"`
	HasAttachments  bool      `json:"hasAttachments"`
	AttachmentNames []string  `json:"attachmentNames,omitempty"`
	Size            int64     `json:"size,omitempty"`
	MessageID       string    `json:"messageId,omitempty"`
}

type MessageDetail struct {
	MessageSummary
	ReplyTo     string             `json:"replyTo,omitempty"`
	Cc          []string           `json:"cc,omitempty"`
	InReplyTo   string             `json:"inReplyTo,omitempty"`
	References  []string           `json:"references,omitempty"`
	Body        string             `json:"body"`
	Truncated   bool               `json:"truncated,omitempty"`
	Attachments []ParsedAttachment `json:"attachments,omitempty"`
}

type ListQuery struct {
	Folder     string
	From       string
	To         string
	Subject    string
	Query      string
	UnreadOnly bool
	Since      *time.Time
	Before     *time.Time
	Limit      int
}

type ListResult struct {
	Folder     string           `json:"folder"`
	TotalMatch int              `json:"totalMatch"`
	Messages   []MessageSummary `json:"messages"`
}

type OrganizeAction string

const (
	ActionMarkRead   OrganizeAction = "mark_read"
	ActionMarkUnread OrganizeAction = "mark_unread"
	ActionArchive    OrganizeAction = "archive"
	ActionDelete     OrganizeAction = "delete"
)

type OrganizeRequest struct {
	Folder       string
	UIDValidity  uint32
	UIDs         []uint32
	Action       OrganizeAction
	TargetFolder string
	Permanent    bool
}

var (
	ErrMailboxChanged    = errors.New("email folder identity changed")
	ErrSelectiveExpunge  = errors.New("server does not support removing only selected messages")
	ErrOrganizeUncertain = errors.New("mail organization result could not be confirmed")
)

type OrganizeItemResult struct {
	UID     uint32 `json:"uid"`
	Success bool   `json:"success"`
	Error   string `json:"error,omitempty"`
}

type OrganizeResult struct {
	Folder       string               `json:"folder"`
	TargetFolder string               `json:"targetFolder,omitempty"`
	Permanent    bool                 `json:"permanent,omitempty"`
	Succeeded    int                  `json:"succeeded"`
	Failed       int                  `json:"failed"`
	Items        []OrganizeItemResult `json:"items"`
}

func connectIMAP(ctx context.Context, cfg Config, opts DialOptions) (*imapclient.Client, func(), error) {
	if !ValidEndpoint(cfg.IMAP) {
		return nil, nil, ErrHostBlocked
	}
	clientOpts := &imapclient.Options{
		TLSConfig:   tlsConfigForHost(cfg.IMAP.Host, opts),
		WordDecoder: newWordDecoder(),
	}
	var conn net.Conn
	var err error
	if cfg.IMAP.Encryption == "tls" {
		conn, err = dialTLS(ctx, cfg.IMAP.Host, cfg.IMAP.Port, opts)
	} else {
		conn, err = dialTCP(ctx, cfg.IMAP.Host, cfg.IMAP.Port, opts)
	}
	if err != nil {
		return nil, nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	var client *imapclient.Client
	if cfg.IMAP.Encryption == "starttls" {
		client, err = imapclient.NewStartTLS(conn, clientOpts)
		if err != nil {
			stop()
			_ = conn.Close()
			if ctx.Err() != nil {
				return nil, nil, ErrTimeout
			}
			return nil, nil, fmt.Errorf("%w: %v", ErrTLSFailed, err)
		}
	} else {
		client = imapclient.New(conn, clientOpts)
	}
	cleanup := func() {
		stop()
		_ = client.Close()
	}
	if err := client.WaitGreeting(); err != nil {
		cleanup()
		if ctx.Err() != nil {
			return nil, nil, ErrTimeout
		}
		return nil, nil, fmt.Errorf("%w: %v", ErrConnectFailed, err)
	}
	// Send RFC 2971 IMAP ID when supported (required by NetEase 163/126 before/after LOGIN).
	sendIMAPID := func() {
		if client.Caps().Has(imap.CapID) {
			_, _ = client.ID(&imap.IDData{
				Name:    "PersonalAgent",
				Version: "1.0.0",
				Vendor:  "PersonalAgent",
			}).Wait()
		}
	}
	sendIMAPID()
	if err := client.Login(cfg.Username, cfg.Password).Wait(); err != nil {
		cleanup()
		if ctx.Err() != nil {
			return nil, nil, ErrTimeout
		}
		return nil, nil, fmt.Errorf("%w: %v", ErrAuthFailed, err)
	}
	sendIMAPID()
	return client, cleanup, nil
}

func TestIMAP(ctx context.Context, cfg Config, opts DialOptions) error {
	client, cleanup, err := connectIMAP(ctx, cfg, opts)
	if err != nil {
		return err
	}
	defer cleanup()
	if _, err := client.List("", "INBOX", nil).Collect(); err != nil {
		if ctx.Err() != nil {
			return ErrTimeout
		}
		return err
	}
	_ = client.Logout().Wait()
	return nil
}

func ListFolders(ctx context.Context, cfg Config, opts DialOptions) ([]Folder, error) {
	client, cleanup, err := connectIMAP(ctx, cfg, opts)
	if err != nil {
		return nil, err
	}
	defer cleanup()
	folders, err := listFoldersOnClient(client)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ErrTimeout
		}
		return nil, err
	}
	_ = client.Logout().Wait()
	return folders, nil
}

func listFoldersOnClient(client *imapclient.Client) ([]Folder, error) {
	items, err := client.List("", "*", nil).Collect()
	if err != nil {
		return nil, err
	}
	out := make([]Folder, 0, len(items))
	for _, item := range items {
		f := Folder{Name: item.Mailbox}
		for _, attr := range item.Attrs {
			f.Attributes = append(f.Attributes, string(attr))
			if f.Role == "" {
				f.Role = folderRoleFromAttr(attr)
			}
		}
		if f.Role == "" {
			f.Role = folderRoleFromName(item.Mailbox)
		}
		out = append(out, f)
	}
	return out, nil
}

func folderRoleFromAttr(attr imap.MailboxAttr) string {
	switch attr {
	case imap.MailboxAttrSent:
		return "sent"
	case imap.MailboxAttrDrafts:
		return "drafts"
	case imap.MailboxAttrArchive, imap.MailboxAttrAll:
		return "archive"
	case imap.MailboxAttrTrash:
		return "trash"
	case imap.MailboxAttrJunk:
		return "junk"
	default:
		return ""
	}
}

func folderRoleFromName(name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	switch {
	case lower == "inbox" || strings.Contains(lower, "收件箱"):
		return "inbox"
	case lower == "sent" || lower == "sent messages" || lower == "sent items" || strings.HasSuffix(lower, "/sent") || strings.Contains(lower, "已发送"):
		return "sent"
	case lower == "drafts" || strings.HasSuffix(lower, "/drafts") || strings.Contains(lower, "草稿"):
		return "drafts"
	case lower == "archive" || strings.HasSuffix(lower, "/archive") || strings.Contains(lower, "归档") || strings.Contains(lower, "所有邮件") || strings.HasSuffix(lower, "/all mail"):
		return "archive"
	case lower == "trash" || lower == "deleted messages" || lower == "deleted items" || lower == "deleted" || strings.HasSuffix(lower, "/trash") || strings.Contains(lower, "已删除") || strings.Contains(lower, "废纸篓") || strings.Contains(lower, "垃圾箱"):
		return "trash"
	case lower == "junk" || lower == "spam" || strings.HasSuffix(lower, "/spam") || strings.HasSuffix(lower, "/junk") || strings.Contains(lower, "垃圾邮件"):
		return "junk"
	default:
		return ""
	}
}

func resolveFolderName(folders []Folder, requested string) string {
	req := strings.TrimSpace(requested)
	if req == "" {
		return "INBOX"
	}
	for _, f := range folders {
		if strings.EqualFold(f.Name, req) {
			return f.Name
		}
	}
	role := folderRoleFromName(req)
	if role == "inbox" {
		return "INBOX"
	}
	if role != "" {
		for _, f := range folders {
			if f.Role == role {
				return f.Name
			}
		}
	}
	return req
}

func ListMessages(ctx context.Context, cfg Config, opts DialOptions, query ListQuery) (ListResult, error) {
	client, cleanup, err := connectIMAP(ctx, cfg, opts)
	if err != nil {
		return ListResult{}, err
	}
	defer cleanup()

	folders, _ := listFoldersOnClient(client)
	folder := resolveFolderName(folders, query.Folder)
	selected, err := client.Select(folder, &imap.SelectOptions{ReadOnly: true}).Wait()
	if err != nil {
		if ctx.Err() != nil {
			return ListResult{}, ErrTimeout
		}
		return ListResult{}, fmt.Errorf("%w: %v", ErrFolderNotFound, err)
	}

	criteria := &imap.SearchCriteria{}
	if query.UnreadOnly {
		criteria.NotFlag = append(criteria.NotFlag, imap.FlagSeen)
	}
	if strings.TrimSpace(query.From) != "" {
		criteria.Header = append(criteria.Header, imap.SearchCriteriaHeaderField{Key: "From", Value: strings.TrimSpace(query.From)})
	}
	if strings.TrimSpace(query.To) != "" {
		criteria.Header = append(criteria.Header, imap.SearchCriteriaHeaderField{Key: "To", Value: strings.TrimSpace(query.To)})
	}
	if strings.TrimSpace(query.Subject) != "" {
		criteria.Header = append(criteria.Header, imap.SearchCriteriaHeaderField{Key: "Subject", Value: strings.TrimSpace(query.Subject)})
	}
	if strings.TrimSpace(query.Query) != "" {
		criteria.Text = append(criteria.Text, strings.TrimSpace(query.Query))
	}
	if query.Since != nil && !query.Since.IsZero() {
		criteria.Since = *query.Since
	}
	if query.Before != nil && !query.Before.IsZero() {
		criteria.Before = *query.Before
	}

	searchData, err := client.UIDSearch(criteria, nil).Wait()
	if err != nil {
		if ctx.Err() != nil {
			return ListResult{}, ErrTimeout
		}
		// Some providers fail UTF-8 TEXT search; fallback to broad search when non-ASCII text query fails.
		if len(criteria.Text) > 0 {
			criteria.Text = nil
			searchData, err = client.UIDSearch(criteria, nil).Wait()
		}
		if err != nil {
			return ListResult{}, err
		}
	}

	uids := searchData.AllUIDs()
	totalMatch := len(uids)
	if totalMatch == 0 {
		_ = client.Logout().Wait()
		return ListResult{Folder: folder, TotalMatch: 0, Messages: []MessageSummary{}}, nil
	}

	slices.Sort(uids)
	slices.Reverse(uids) // newest first
	limit := query.Limit
	if limit <= 0 {
		limit = 20
	}
	if len(uids) > limit {
		uids = uids[:limit]
	}

	var uidSet imap.UIDSet
	for _, uid := range uids {
		uidSet.AddNum(uid)
	}
	fetched, err := client.Fetch(uidSet, &imap.FetchOptions{
		UID:           true,
		Envelope:      true,
		Flags:         true,
		InternalDate:  true,
		RFC822Size:    true,
		BodyStructure: &imap.FetchItemBodyStructure{Extended: true},
	}).Collect()
	if err != nil {
		if ctx.Err() != nil {
			return ListResult{}, ErrTimeout
		}
		return ListResult{}, err
	}
	_ = client.Logout().Wait()

	byUID := make(map[uint32]MessageSummary, len(fetched))
	for _, msg := range fetched {
		summary := buildSummary(folder, selected.UIDValidity, msg)
		if summary.UID > 0 {
			byUID[summary.UID] = summary
		}
	}
	out := make([]MessageSummary, 0, len(uids))
	for _, uid := range uids {
		if item, ok := byUID[uint32(uid)]; ok {
			out = append(out, item)
		}
	}
	return ListResult{Folder: folder, TotalMatch: totalMatch, Messages: out}, nil
}

func buildSummary(folder string, uidValidity uint32, msg *imapclient.FetchMessageBuffer) MessageSummary {
	s := MessageSummary{
		UID:         uint32(msg.UID),
		UIDValidity: uidValidity,
		Folder:      folder,
		Date:        msg.InternalDate.UTC(),
		Size:        msg.RFC822Size,
	}
	for _, flag := range msg.Flags {
		if flag == imap.FlagSeen {
			s.Seen = true
		}
	}
	if msg.Envelope != nil {
		s.Subject = decodeHeaderValue(msg.Envelope.Subject)
		if len(msg.Envelope.From) > 0 {
			s.From = formatIMAPAddress(msg.Envelope.From[0])
		}
		for _, a := range msg.Envelope.To {
			if formatted := formatIMAPAddress(a); formatted != "" {
				s.To = append(s.To, formatted)
			}
		}
		if !msg.Envelope.Date.IsZero() {
			s.Date = msg.Envelope.Date.UTC()
		}
		if msg.Envelope.MessageID != "" {
			s.MessageID = "<" + strings.Trim(msg.Envelope.MessageID, "<> ") + ">"
		}
	}
	if msg.BodyStructure != nil {
		names := extractAttachmentNames(msg.BodyStructure)
		if len(names) > 0 {
			s.HasAttachments = true
			s.AttachmentNames = names
		}
	}
	return s
}

func formatIMAPAddress(a imap.Address) string {
	addr := a.Addr()
	name := decodeHeaderValue(a.Name)
	if name == "" {
		return addr
	}
	if addr == "" {
		return name
	}
	return fmt.Sprintf("%s <%s>", name, addr)
}

func extractAttachmentNames(bs imap.BodyStructure) []string {
	var names []string
	var walk func(imap.BodyStructure)
	walk = func(node imap.BodyStructure) {
		switch part := node.(type) {
		case *imap.BodyStructureMultiPart:
			for _, child := range part.Children {
				walk(child)
			}
		case *imap.BodyStructureSinglePart:
			disp := part.Disposition()
			filename := ""
			isAttachment := false
			if disp != nil {
				if strings.EqualFold(disp.Value, "attachment") {
					isAttachment = true
				}
				if disp.Params != nil {
					filename = disp.Params["filename"]
				}
			}
			if filename == "" && part.Params != nil {
				filename = part.Params["name"]
			}
			if filename != "" && (isAttachment || (!strings.EqualFold(part.Type, "text") && !strings.EqualFold(part.Type, "multipart"))) {
				names = append(names, sanitizeFilename(filename, len(names)))
			}
		}
	}
	walk(bs)
	return names
}

func FetchMessages(ctx context.Context, cfg Config, opts DialOptions, folder string, uids []uint32, includeAttachments bool, maxAttachmentBytes int64) ([]MessageDetail, error) {
	if len(uids) == 0 {
		return nil, nil
	}
	client, cleanup, err := connectIMAP(ctx, cfg, opts)
	if err != nil {
		return nil, err
	}
	defer cleanup()

	folders, _ := listFoldersOnClient(client)
	resolvedFolder := resolveFolderName(folders, folder)
	selected, err := client.Select(resolvedFolder, &imap.SelectOptions{ReadOnly: true}).Wait()
	if err != nil {
		if ctx.Err() != nil {
			return nil, ErrTimeout
		}
		return nil, fmt.Errorf("%w: %v", ErrFolderNotFound, err)
	}

	var uidSet imap.UIDSet
	for _, uid := range uids {
		uidSet.AddNum(imap.UID(uid))
	}
	bodySection := &imap.FetchItemBodySection{Peek: true}
	fetched, err := client.Fetch(uidSet, &imap.FetchOptions{
		UID:          true,
		Envelope:     true,
		Flags:        true,
		InternalDate: true,
		RFC822Size:   true,
		BodySection:  []*imap.FetchItemBodySection{bodySection},
	}).Collect()
	if err != nil {
		if ctx.Err() != nil {
			return nil, ErrTimeout
		}
		return nil, err
	}
	_ = client.Logout().Wait()

	byUID := make(map[uint32]MessageDetail, len(fetched))
	for _, msg := range fetched {
		summary := buildSummary(resolvedFolder, selected.UIDValidity, msg)
		raw := msg.FindBodySection(bodySection)
		parsed, _ := ParseMIME(raw, includeAttachments, maxAttachmentBytes)
		detail := MessageDetail{
			MessageSummary: summary,
			ReplyTo:        parsed.ReplyTo,
			Cc:             parsed.Cc,
			InReplyTo:      parsed.InReplyTo,
			References:     parsed.References,
			Body:           parsed.TextBody,
			Truncated:      parsed.Truncated,
			Attachments:    parsed.Attachments,
		}
		if detail.Subject == "" {
			detail.Subject = parsed.Subject
		}
		if detail.From == "" {
			detail.From = parsed.From
		}
		if len(detail.To) == 0 {
			detail.To = parsed.To
		}
		if detail.MessageID == "" {
			detail.MessageID = parsed.MessageID
		}
		if detail.Date.IsZero() && !parsed.Date.IsZero() {
			detail.Date = parsed.Date
		}
		if len(detail.Attachments) > 0 {
			detail.HasAttachments = true
			detail.AttachmentNames = make([]string, 0, len(detail.Attachments))
			for _, a := range detail.Attachments {
				detail.AttachmentNames = append(detail.AttachmentNames, a.Filename)
			}
		}
		byUID[detail.UID] = detail
	}

	out := make([]MessageDetail, 0, len(uids))
	for _, uid := range uids {
		if d, ok := byUID[uid]; ok {
			out = append(out, d)
		}
	}
	return out, nil
}

func OrganizeMessages(ctx context.Context, cfg Config, opts DialOptions, req OrganizeRequest) (OrganizeResult, error) {
	if len(req.UIDs) == 0 {
		return OrganizeResult{}, nil
	}
	client, cleanup, err := connectIMAP(ctx, cfg, opts)
	if err != nil {
		return OrganizeResult{}, err
	}
	defer cleanup()

	// Select the exact folder from the draft. Re-resolving a role could select a different folder.
	selected, err := client.Select(req.Folder, nil).Wait()
	if err != nil {
		if ctx.Err() != nil {
			return OrganizeResult{}, ErrTimeout
		}
		return OrganizeResult{}, fmt.Errorf("%w: %v", ErrFolderNotFound, err)
	}
	if req.UIDValidity == 0 || selected.UIDValidity != req.UIDValidity {
		return OrganizeResult{}, ErrMailboxChanged
	}

	result := OrganizeResult{
		Folder:       req.Folder,
		TargetFolder: req.TargetFolder,
		Permanent:    req.Permanent,
		Items:        make([]OrganizeItemResult, 0, len(req.UIDs)),
	}
	hasMove := client.Caps().Has(imap.CapMove)
	hasUIDPlus := client.Caps().Has(imap.CapUIDPlus)
	if req.Action == ActionArchive || req.Action == ActionDelete {
		if !req.Permanent && req.TargetFolder == "" {
			return result, ErrFolderNotFound
		}
		if !hasUIDPlus && (req.Permanent || !hasMove) {
			return result, ErrSelectiveExpunge
		}
	}

	for _, uid := range req.UIDs {
		if ctx.Err() != nil {
			if result.Succeeded > 0 {
				return result, ErrOrganizeUncertain
			}
			return result, ErrTimeout
		}
		var set imap.UIDSet
		set.AddNum(imap.UID(uid))
		var opErr error
		switch req.Action {
		case ActionMarkRead:
			opErr = client.Store(set, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagSeen}}, nil).Close()
		case ActionMarkUnread:
			opErr = client.Store(set, &imap.StoreFlags{Op: imap.StoreFlagsDel, Silent: true, Flags: []imap.Flag{imap.FlagSeen}}, nil).Close()
		case ActionArchive, ActionDelete:
			opErr = moveOrDeleteUID(client, set, req, hasMove)
		default:
			return result, errors.New("unsupported organize action")
		}
		if opErr != nil {
			if errors.Is(opErr, ErrOrganizeUncertain) {
				return result, opErr
			}
			if ctx.Err() != nil {
				return result, ErrTimeout
			}
			result.Failed++
			result.Items = append(result.Items, OrganizeItemResult{UID: uid, Success: false, Error: opErr.Error()})
		} else {
			result.Succeeded++
			result.Items = append(result.Items, OrganizeItemResult{UID: uid, Success: true})
		}
	}
	_ = client.Logout().Wait()
	return result, nil
}

func moveOrDeleteUID(client *imapclient.Client, set imap.UIDSet, req OrganizeRequest, hasMove bool) error {
	if !req.Permanent {
		if hasMove {
			_, err := client.Move(set, req.TargetFolder).Wait()
			if err != nil {
				return ErrOrganizeUncertain
			}
			return nil
		}
		if _, err := client.Copy(set, req.TargetFolder).Wait(); err != nil {
			var rejection *imap.Error
			if errors.As(err, &rejection) {
				return err
			}
			return ErrOrganizeUncertain
		}
	}
	if err := client.Store(set, &imap.StoreFlags{Op: imap.StoreFlagsAdd, Silent: true, Flags: []imap.Flag{imap.FlagDeleted}}, nil).Close(); err != nil {
		return ErrOrganizeUncertain
	}
	if err := client.UIDExpunge(set).Close(); err != nil {
		return ErrOrganizeUncertain
	}
	return nil
}
