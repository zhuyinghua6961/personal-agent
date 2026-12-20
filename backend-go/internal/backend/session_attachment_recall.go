package backend

import (
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/google/uuid"
)

var (
	fileUploadNumber            = regexp.MustCompile(`(?i)第\s*([0-9]{1,4}|[零〇一二两三四五六七八九十百千]{1,8})\s*(次(?:上传|发送|发|传)|张(?:图片|图|截图|照片)?|份(?:文件|文档|表格)?|个(?:附件|文件|文档|表格))(?:的)?`)
	firstFileUpload             = regexp.MustCompile(`(?i)最早(?:上传|发|传)的?|\bfirst (?:uploaded |previously uploaded )?(?:image|picture|file|document|attachment|pdf|csv)\b`)
	lastFileUpload              = regexp.MustCompile(`(?i)(?:最后|最近)一次(?:上传|发|传)的?|最后一(?:张|份)(?:图|截图|照片|文件|文档)|\blast (?:uploaded |previously uploaded )?(?:image|picture|file|document|attachment|pdf|csv)\b`)
	imageFileReference          = regexp.MustCompile(`(?i)图(?:片)?|截图|照片|\b(?:image|picture|photo|screenshot)\b`)
	multipleFileReference       = regexp.MustCompile(`(?i)对比|比较|分别|各张|各份|\b(?:compare|comparison|versus|respectively)\b`)
	allNamedFiles               = regexp.MustCompile(`(?i)两张|两份|两个文件|两次上传|\bboth\b`)
	explicitAttachmentExtension = regexp.MustCompile(`(?i)\.(?:pdf|docx|pptx|xlsx|csv|txt|md|markdown|png|jpe?g|gif|webp)(?:$|[^a-z0-9._-])`)
)

type uploadReference struct {
	position int
	image    bool
}

func attachmentUploadReference(question string) uploadReference {
	plain := quotedText.ReplaceAllString(question, " ")
	if multipleFileReference.MatchString(plain) {
		return uploadReference{}
	}
	image := imageFileReference.MatchString(plain)
	matches := fileUploadNumber.FindAllStringSubmatch(plain, -1)
	if len(matches) > 1 {
		return uploadReference{}
	}
	if len(matches) == 1 {
		return uploadReference{documentPageNumber(matches[0][1]), image || strings.HasPrefix(matches[0][2], "张")}
	}
	if firstFileUpload.MatchString(plain) {
		return uploadReference{1, image}
	}
	if lastFileUpload.MatchString(plain) {
		return uploadReference{-1, image}
	}
	return uploadReference{}
}

func selectedSessionFiles(answers *clarificationContext, question, prefix string) []string {
	if answers == nil {
		return nil
	}
	var files []string
	for _, answer := range answers.Resolved {
		raw, ok := strings.CutPrefix(answer.OptionID, prefix)
		if answer.QuestionID != question || !ok {
			continue
		}
		if id, err := uuid.Parse(raw); err == nil {
			files = append(files, id.String())
		}
	}
	return files
}

// The ordinal is resolved before Intent so every attachment operation uses the
// same candidate number, including vision, spreadsheets, and file export.
func (s *sessionEvidence) focusAttachment(question string, chosen []string) (bool, *clarificationQuestion) {
	if len(chosen) == 1 {
		at := slices.IndexFunc(s.files, func(file turnAttachment) bool { return file.id == chosen[0] })
		if at < 0 {
			return false, &clarificationQuestion{ID: "session_file", Required: true, Prompt: "选中的附件已经不可用。请选择其他附件或重新上传。"}
		}
		s.keepAttachment(at)
		return true, nil
	}
	if multipleFileReference.MatchString(quotedText.ReplaceAllString(question, " ")) {
		return false, nil
	}
	var named []intentSessionFile
	for _, item := range s.history {
		if item.Named {
			named = append(named, item)
		}
	}
	currentNamed := 0
	for i := 0; i < s.current; i++ {
		if mentionsFilename(question, s.files[i].name) {
			currentNamed++
		}
	}
	if currentNamed > 0 || slices.ContainsFunc(named, func(item intentSessionFile) bool {
		return !strings.EqualFold(s.files[item.ID-1].name, s.files[named[0].ID-1].name)
	}) {
		return false, nil
	}
	ref := attachmentUploadReference(question)
	if ref.position != 0 {
		if len(named) > 0 {
			// An ordinal next to a filename refers to that filename's upload order.
			for _, item := range named {
				if ref.position == item.NameOrdinal || ref.position == -1 && item.LastNamed {
					s.keepAttachment(item.ID - 1)
					return true, nil
				}
			}
			return false, s.attachmentChoice(named, "这个文件名找不到你指定的上传次序。你想看哪一份？")
		}
		if !explicitAttachmentExtension.MatchString(question) {
			for _, item := range s.history {
				if !ref.image && (ref.position == item.Ordinal || ref.position == -1 && item.Last) ||
					ref.image && item.ImageOrdinal != 0 && (ref.position == item.ImageOrdinal || ref.position == -1 && item.LastImage) {
					s.keepAttachment(item.ID - 1)
					return true, nil
				}
			}
			return false, s.attachmentChoice(nil, "找不到你指定上传次序的附件。请提供文件名或更多内容线索。")
		}
	}
	if len(named) > 1 && !allNamedFiles.MatchString(question) {
		return false, s.attachmentChoice(named, "这个会话里有多份同名附件。你想看哪一份？")
	}
	return false, nil
}

func (s *sessionEvidence) keepAttachment(index int) {
	var history []intentSessionFile
	for _, item := range s.history {
		if item.ID == index+1 {
			item.ID = 1
			history = append(history, item)
			break
		}
	}
	if index < s.current {
		s.current = 1
	} else {
		s.current = 0
	}
	s.files, s.history = []turnAttachment{s.files[index]}, history
}

func (s sessionEvidence) attachmentChoice(candidates []intentSessionFile, prompt string) *clarificationQuestion {
	question := &clarificationQuestion{ID: "session_file", Required: true, Prompt: prompt}
	slices.SortFunc(candidates, func(a, b intentSessionFile) int { return a.Ordinal - b.Ordinal })
	for _, item := range candidates[:min(5, len(candidates))] {
		file := s.files[item.ID-1]
		name := []rune(file.name)
		question.Options = append(question.Options, clarificationOption{
			ID:    "file_" + strings.ReplaceAll(file.id, "-", ""),
			Label: fmt.Sprintf("%s（第 %d 个上传的附件）", string(name[:min(120, len(name))]), item.Ordinal),
		})
	}
	return question
}
