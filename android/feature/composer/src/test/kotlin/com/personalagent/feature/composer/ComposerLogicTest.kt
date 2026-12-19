package com.personalagent.feature.composer

import com.personalagent.core.model.ChatModel
import com.personalagent.core.model.McpConnection
import com.personalagent.core.model.McpMode
import com.personalagent.core.model.McpSelection
import com.personalagent.core.model.McpTool
import com.personalagent.core.model.ModelThinkingSpec
import com.personalagent.core.model.Skill
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ComposerLogicTest {
    private val skills = listOf(
        Skill(id = "generate-file", name = "文件生成", description = "导出文档", inputHint = "输入需求"),
        Skill(id = "table-clean", name = "表格清洗", description = "处理 Excel", inputHint = "上传表格"),
        Skill(id = "table-clean-v2", name = "表格清洗", description = "新版处理", inputHint = "上传表格"),
    )

    @Test
    fun slashTriggersAndSkillSelectionResolveCollisions() {
        assertTrue(shouldOpenSlashSkillPicker("/", skills).first)
        assertTrue(shouldOpenSlashSkillPicker("/ski", skills).first)
        assertTrue(shouldOpenSlashSkillPicker("/skills ", skills).first)
        assertFalse(shouldOpenSlashSkillPicker("/skills 文件生成 帮我写周报", skills).first)

        // Unique name uses display name
        assertEquals(
            "/skills 文件生成 ",
            applySkillSelection("/sk", skills[0], skills),
        )
        // Colliding name falls back to skill id
        assertEquals(
            "/skills table-clean 核对数据",
            applySkillSelection("核对数据", skills[1], skills),
        )
    }

    @Test
    fun thinkingEffortFiltersNoneWhenEnabledAndClearsWhenDisabled() {
        val model = ChatModel(
            id = "m1",
            name = "Reasoner",
            providerName = "OpenAI",
            thinking = ModelThinkingSpec(
                modes = listOf("enabled", "disabled"),
                efforts = listOf("none", "low", "medium", "high"),
            ),
        )
        assertEquals(listOf("low", "medium", "high"), resolveAvailableEfforts(model, "enabled"))
        assertEquals(emptyList<String>(), resolveAvailableEfforts(model, "disabled"))
        assertEquals(listOf("none", "low", "medium", "high"), resolveAvailableEfforts(model, "default"))
        assertEquals("", resolveThinkingEffort(model, "enabled", "none"))
        assertEquals("high", resolveThinkingEffort(model, "enabled", "high"))
    }

    @Test
    fun manualMcpSelectionEnforcesMaxConnectionsAndToolLimits() {
        fun conn(id: String, toolCount: Int, enabled: Boolean = true) = McpConnection(
            id = id,
            name = "Conn-$id",
            enabled = enabled,
            tools = List(toolCount) { idx -> McpTool(name = "t$idx", title = "Tool $idx") },
        )

        val c1 = conn("c1", 5)
        val c2 = conn("c2", 5)
        val c3 = conn("c3", 3) // pushes total to 13 > 12
        val c4 = conn("c4", 2) // pushes total to 12 <= 12
        val c5 = conn("c5", 1) // 4th connection -> blocked even if tools <= 12
        val disabled = conn("c6", 1, enabled = false)
        val all = listOf(c1, c2, c3, c4, c5, disabled)

        var selected = emptyList<String>()
        selected = toggleMcpConnection(selected, c1, all)
        selected = toggleMcpConnection(selected, c2, all)
        assertEquals(listOf("c1", "c2"), selected)
        assertEquals(10, selectedMcpToolCount(selected, all))

        // Tool limit exceeded (> 12)
        assertFalse(canToggleMcpConnection(selected, c3, all))
        assertEquals(listOf("c1", "c2"), toggleMcpConnection(selected, c3, all))

        // Exactly 12 tools with 3 connections is allowed
        assertTrue(canToggleMcpConnection(selected, c4, all))
        selected = toggleMcpConnection(selected, c4, all)
        assertEquals(listOf("c1", "c2", "c4"), selected)

        // 4th connection is blocked
        assertFalse(canToggleMcpConnection(selected, c5, all))
        // Disabled connection is blocked
        assertFalse(canToggleMcpConnection(emptyList(), disabled, all))
        // Unchecking an already selected connection is always allowed
        assertTrue(canToggleMcpConnection(selected, c1, all))
        assertEquals(listOf("c2", "c4"), toggleMcpConnection(selected, c1, all))

        assertEquals("本轮 MCP · 自动匹配", mcpSelectionContentDescription(McpSelection(McpMode.AUTO)))
        assertEquals("本轮 MCP · 手动选择（未选连接）", mcpSelectionContentDescription(McpSelection(McpMode.MANUAL)))
        assertEquals("本轮 MCP · 手动选择 2 个连接", mcpSelectionContentDescription(McpSelection(McpMode.MANUAL, listOf("c2", "c4"))))
        assertEquals("本轮 MCP · 关闭", mcpSelectionContentDescription(McpSelection(McpMode.OFF)))
    }
}
