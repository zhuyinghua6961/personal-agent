package skills

import (
	"crypto/sha256"
	"embed"
	"fmt"
)

//go:embed definitions/*.md
var definitions embed.FS

type Definition struct {
	ID          string `json:"id"`
	Version     string `json:"version"`
	Name        string `json:"name"`
	Description string `json:"description"`
	InputHint   string `json:"inputHint"`
	Prompt      string `json:"-"`
}

const CreatorID = "create-skill"
const GenerateID = "generate-file"

var catalog = []Definition{
	{ID: "document-summary", Name: "文档总结", Description: "总结附件或保存的网页资料，覆盖主要章节和结论", InputHint: "上传文档或指定已保存的资料"},
	{ID: "material-comparison", Name: "资料对比", Description: "按相同维度比较两份以上的文档、表格或网页版本", InputHint: "选择至少两份资料并说明比较重点"},
	{ID: "research-brief", Name: "调研简报", Description: "围绕多个问题取证，整理带出处的调研简报", InputHint: "说明调研主题、范围和关注点"},
	{ID: GenerateID, Name: "文档生成", Description: "把当前请求或提供的资料生成可下载文件", InputHint: "说明内容并选择 Markdown、Word、PDF 或 Excel"},
	{ID: CreatorID, Name: "创建技能", Description: "在对话中生成可重复使用的技能草稿", InputHint: "说明技能要完成的任务和预期输出"},
}

func init() {
	for i := range catalog {
		item := &catalog[i]
		raw, err := definitions.ReadFile("definitions/" + item.ID + ".md")
		if err != nil {
			panic(err)
		}
		item.Prompt = string(raw)
		item.Version = fmt.Sprintf("%x", sha256.Sum256(raw))
	}
}

func List() []Definition { return append([]Definition(nil), catalog...) }

func Find(id string) (Definition, bool) {
	for _, item := range catalog {
		if item.ID == id {
			return item, true
		}
	}
	return Definition{}, false
}
