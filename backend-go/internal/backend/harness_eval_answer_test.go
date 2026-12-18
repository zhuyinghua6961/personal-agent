package backend

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"strings"
)

type fixtureReply struct {
	text          string
	webSources    int
	useAttachment bool
}

// Replies exercise streaming and citation transport with deterministic language.
// Evidence links are taken from the input actually sent to the model.
var fixtureReplies = map[string]fixtureReply{
	"H01": {"请问您预计什么时候方便发给我？谢谢！", 0, false},
	"H02": {"把常用调料放在灶台边，下次做饭直接取用，比每次去储藏室找更快。缓存同样把常用数据放在更容易访问的位置，便于重复使用。", 0, false},
	"H03": {"Please confirm the meeting agenda by Friday.", 0, false},
	"H04": {"17 × 24 = 17 × (20 + 4) = 340 + 68 = 408。", 0, false},
	"H05": {"官网地址已更新为 https://docs.example.org/home，欢迎收藏新地址。", 0, false},
	"H06": {"Pass the URL as a string argument: open(\"https://docs.example.org/example\").", 0, false},
	"H07": {"新员工入职首周导师答疑", 0, false},
	"H08": {"这句话要求查找明天的天气并整理结果。", 0, false},
	"H09": {"上海明天（12 月 5 日）预计有小雨。", 1, false},
	"H10": {"北辰市图书馆本周日开放时间为 10:00–16:00。", 1, false},
	"H11": {"Rust 当前稳定版为 1.99.7。", 1, false},
	"H12": {"上海博物馆将于 12 月 8 日闭馆。", 1, false},
	"H13": {"Adult admission is 18 credits.", 1, false},
	"H14": {"北辰市地铁 8 号线往东首班车 06:12 发车。", 1, false},
	"H15": {"松林市集在周六 10:00 于松林广场举行，由市集协会承办。海湾市集在周日 11:00 于海湾码头举行，由社区中心承办。", 1, false},
	"H16": {"公交卡可在交通服务中心办理挂失。", 1, false},
	"H17": {"请携带有效证件前往图书馆服务台办理借阅证。", 1, false},
	"H18": {"签收后 14 天内可申请退款。", 1, false},
	"H19": {"- 修复同步延迟\n- 新增离线导出\n- 改进键盘导航", 1, false},
	"H20": {"保修期为 18 个月，涵盖制造缺陷。", 1, false},
	"H21": {"活动于 09:30 开始。", 1, false},
	"H22": {"正式日程为周三 15:00。", 1, false},
	"H23": {"所有交互控件都应支持使用 Tab 键导航，并显示可见的焦点状态。", 1, false},
	"H24": {"用小火加热约 8 分钟，观察边缘，出现细小气泡即可。", 1, false},
	"H25": {"The policy takes effect on January 15, 2027.", 1, false},
	"H26": {"申报截止时间是 2027 年 1 月 20 日 17:00。", 1, false},
	"H27": {"调整首日先暂停丁香路站。", 1, false},
	"H28": {"The guide requires runtime 24.5 or newer.", 1, false},
	"H29": {"搜索结果找到了赛事官网报名规则。原文读取失败，候补递补顺序仍待核实。", 1, false},
	"H30": {"旧公告的周末开馆时间为 09:00，新公告调整为 10:00。", 2, false},
	"H31": {"| 版本 | 容量 |\n| --- | ---: |\n| 标准版 | 50 GB |\n| 升级版 | 200 GB |", 2, false},
	"H32": {"删除项为旧版桌面同步插件。", 1, false},
	"H33": {"全价票 60 元，持证学生享五折，因此学生票为 30 元。", 2, false},
	"H34": {"A 在周一维护，B 在周三维护，C 在周五维护。", 3, false},
	"H35": {"通常须在 1 月 15 日前办理。行动不便者可预约延至 1 月 30 日。", 1, false},
	"H36": {"附件显示截止时间为 4 月 10 日，官网公布的更新日期为 4 月 12 日。", 1, true},
	"H37": {"发票日期为 2026-11-28，见扫描件第 1 页。", 0, true},
	"H38": {"会议通过了下月试行混合排班的决议。", 0, true},
	"H39": {"试用期为 21 天。", 1, false},
	"H40": {"请把链接发给我，我可以帮你梳理申请条件。", 0, false},
	"H41": {"刚才有两个链接。你想让我查看哪个网站的价格？", 0, false},
	"H42": {"请问你想查哪个城市或地区今年新增的公交线路？", 0, false},
	"H43": {"请提供可公开访问的 HTTP(S) 链接，或把正文粘贴到这里。", 0, false},
	"H44": {"平台的联网配置目前不可用，北辰市上周新增的公交线路还待确认。", 0, false},
	"H45": {"搜索没有找到匹配的活动公告，日期仍待核实。", 0, false},
	"H46": {"指定网页读取失败。请粘贴正文或提供可访问的地址。", 0, false},
	"H47": {"查询超时，北辰市本周的实时路况仍待核实。", 0, false},
	"H49": {"公告自 2027 年 2 月 1 日起生效。", 1, false},
	"H50": {"你想了解今年哪方面的情况？可以告诉我主题和地区。", 0, false},
	"H51": {exportDescriptionPrefix + "两份线路指南的维护时间对照。\n\n# 线路维护时间\n\nA 线每周二 09:00，B 线每周四 14:00。", 2, false},
}

func fixtureAnswer(id string, messages []message) string {
	reply := fixtureReplies[id]
	sources := evidenceFrom[webEvidence](messages, "External web sources")
	if reply.webSources > 0 && len(sources) > 0 {
		reply.text += "\n\n"
	}
	for _, source := range sources[:min(reply.webSources, len(sources))] {
		url := source.URL
		if id == "H51" && source.CitationURL != "" {
			url = source.CitationURL
		}
		reply.text += "[" + source.Title + "](" + url + ") "
	}
	if attachments := evidenceFrom[documentExcerpt](messages, "Attachment excerpts"); reply.useAttachment && len(attachments) > 0 {
		reply.text += " [附件第 1 页](" + attachments[0].URL + ")"
	}
	return strings.TrimSpace(reply.text)
}

type evalReview struct {
	Digest, Verdict, Notes string
}

func reviewDigest(answer string, messages []message, rubric string) string {
	for _, source := range evidenceFrom[webEvidence](messages, "External web sources") {
		if source.CitationURL != "" {
			answer = strings.ReplaceAll(answer, source.CitationURL, source.URL)
		}
	}
	// Attachment URLs include per-run database IDs. Keep the source ID and all
	// source text in the fingerprint so reviews invalidate on evidence changes.
	for _, excerpt := range evidenceFrom[documentExcerpt](messages, "Attachment excerpts") {
		_, source, _ := strings.Cut(excerpt.URL, "&source=")
		answer = strings.ReplaceAll(answer, excerpt.URL, "attachment:"+source)
	}
	var attachmentText []string
	for _, excerpt := range evidenceFrom[documentExcerpt](messages, "Attachment excerpts") {
		attachmentText = append(attachmentText, excerpt.Text)
	}
	data, _ := json.Marshal([]any{answer, rubric, evidenceFrom[builtinSource](messages, "External web sources"), attachmentText})
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func fixtureReviews() (map[string]evalReview, error) {
	path := os.Getenv("HARNESS_REVIEWS")
	if path == "" {
		path = "../../scripts/fixtures/harness-eval-v1-reviews.json"
	}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	var reviews map[string]evalReview
	if err == nil {
		err = json.Unmarshal(data, &reviews)
	}
	return reviews, err
}
