package backend

import (
	"fmt"
	"net/url"
	"slices"
	"strings"
)

type attachmentLink struct {
	id, href, label string
}

func (input *chatInput) addAttachmentLink(id, name, href string, priority bool) {
	if href == "" || slices.ContainsFunc(input.attachmentLinks, func(link attachmentLink) bool { return link.href == href }) {
		return
	}
	query, err := url.ParseQuery(strings.TrimPrefix(href, "/?"))
	if err != nil || query.Get("attachment") != id || !strings.HasPrefix(href, "/?conversation="+input.ConversationID+"&attachment=") {
		return
	}
	source := query.Get("source")
	switch {
	case strings.HasPrefix(source, "p"):
		page, _, _ := strings.Cut(source[1:], "-")
		name += " 第 " + page + " 页"
	case strings.HasPrefix(source, "l"):
		first, last, _ := strings.Cut(source[1:], "-")
		if first != last {
			first += "–" + last
		}
		name += " 第 " + first + " 行"
	}
	if cell := query.Get("cell"); cell != "" {
		name += " " + cell
	}
	link := attachmentLink{id, href, name}
	if priority {
		input.attachmentLinks = slices.Insert(input.attachmentLinks, input.attachmentLinkPriority, link)
		input.attachmentLinkPriority++
	} else {
		input.attachmentLinks = append(input.attachmentLinks, link)
	}
}

func (input chatInput) answerSourceFooter() string {
	var sections []string
	if input.documentReadNotice != "" {
		sections = append(sections, input.documentReadNotice)
	}
	if len(input.recalledMessageLinks) != 0 {
		sections = append(sections, "回读记录 · "+strings.Join(input.recalledMessageLinks, " · "))
	}
	var sources []string
	seenFiles := map[string]bool{}
	seenLinks := map[string]bool{}
	const maxAnswerLinks = 8
	for _, singlePerFile := range []bool{true, false} {
		for _, link := range input.attachmentLinks {
			if len(sources) >= maxAnswerLinks || seenLinks[link.href] || singlePerFile && seenFiles[link.id] {
				continue
			}
			label := strings.NewReplacer("\\", "\\\\", "[", "\\[", "]", "\\]", "\n", " ", "\r", " ").Replace(link.label)
			sources = append(sources, fmt.Sprintf("[%s](%s)", label, link.href))
			seenFiles[link.id], seenLinks[link.href] = true, true
		}
	}
	if len(sources) != 0 {
		sections = append(sections, "附件来源 · "+strings.Join(sources, " · "))
	}
	if len(sections) == 0 {
		return ""
	}
	return "\n\n" + strings.Join(sections, "\n\n")
}

func (input *chatInput) addTableLinks(files []turnAttachment, result any) {
	switch result := result.(type) {
	case []object:
		for _, item := range result {
			input.addTableLinks(files, item)
		}
	case object:
		for _, key := range []string{"url", "amountUrl", "keyUrl"} {
			href, ok := result[key].(string)
			if !ok {
				continue
			}
			for _, file := range files {
				base := documentSourceURL(input.ConversationID, file.id, "")
				if href == base || strings.HasPrefix(href, base+"&source=") {
					input.addAttachmentLink(file.id, file.name, href, true)
					break
				}
			}
		}
		for _, key := range []string{"groups", "orders", "left", "right", "rows", "sources", "cells"} {
			input.addTableLinks(files, result[key])
		}
	}
}
