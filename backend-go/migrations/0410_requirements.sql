CREATE TABLE requirements (
  id uuid PRIMARY KEY,
  title text NOT NULL CHECK (btrim(title) <> ''),
  description text,
  status text NOT NULL CHECK (status IN ('candidate', 'pending', 'completed')),
  due_date date,
  completed_at timestamptz(3),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_by text,
  creation_key text,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CHECK (status = 'completed' OR completed_at IS NULL),
  UNIQUE (created_by, creation_key)
);

CREATE INDEX requirements_status_created_idx ON requirements (status, created_at DESC, id DESC);

-- Initial snapshot from docs/roadmap.md and features delivered since that update.
INSERT INTO requirements (id, title, description, status) VALUES
  ('c6d82b14-ec87-4209-928b-a11ab3840001', '账号与工作区', '支持账号登录注册、个人资料、工作区附件浏览。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840002', '云端对话', '支持多轮流式对话、跨设备同步、置顶、归档与恢复。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840003', '文档问答', '支持文档解析、附件追问、引用跳转和扫描件 OCR。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840004', '模型与个人偏好', '支持按用途配置模型，以及设置称呼、回复风格和语言。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840005', '内置工具与 Harness', '支持搜索、网页抓取、OCR、语音输入和工具编排。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840006', '执行过程与网页证据', '支持查看工具执行过程、引用来源和管理端对话轨迹。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840007', '上下文管理', '支持滚动摘要、近期原文和上下文用量展示。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840008', 'Harness 回归', '覆盖工具编排、证据引用与取消。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840009', '定时任务', '支持一次性和周期执行、时区、暂停、手动运行和运行历史。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840010', '内置技能与文档生成', '提供内置技能并支持生成和下载文档。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840011', '会话分享', '支持通过分享链接查看会话。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840012', '钱包与用量计费', '支持充值兑换、对话用量计费和计费对账。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840013', '模型价格同步', '支持自动同步模型价格及手动选择有歧义的报价来源。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840021', '网页资料快照', '保存按会话、轮次和工具步骤记录的搜索片段和网页正文。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840022', '历史引用预览', '从执行过程和回答引用打开当时的网页资料。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840023', '追问复用与更新对比', '追问优先复用已有网页资料，核查时效时抓取新版本。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840024', '长网页取证评测', '验证长论文和公告的章节覆盖、引用准确性和开销。', 'candidate'),
  ('c6d82b14-ec87-4209-928b-a11ab3840025', '图片与多类型文件问答', '支持图片、Word、Excel、CSV 和 PPT 的问答及引用定位。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840026', '补充基础工具', '支持可编排的计算和日期时间工具。', 'completed'),
  ('c6d82b14-ec87-4209-928b-a11ab3840027', '语音扩展', '评估实时转写、长音频和语音播报。', 'candidate'),
  ('c6d82b14-ec87-4209-928b-a11ab3840028', '对话搜索与记忆', '增加对话搜索以及跨会话记忆的管理。', 'candidate'),
  ('c6d82b14-ec87-4209-928b-a11ab3840029', '轨迹留存管理', '支持配置工具轨迹及网页快照的保留期限。', 'candidate');
