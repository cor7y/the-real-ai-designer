"""三段提示词，与方案原文一致。大括号是代码里填入的变量（用 fill() 填，不用 str.format，
因为 DIRECTIONS 里的 JSON 示例本身带大括号）。"""
import re

DIRECTIONS = """下面是一场产品讨论的实时转录，可能有口误、跑题、反复和没说完的话。

<transcript>
{transcript}
</transcript>

读完后，提出 3 个产品原型方向。
- 3 个方向要对讨论做出明显不同的解读，不只是换布局或配色。
- 讨论里模糊、有分歧、没说清的地方，正是分叉的好位置。
- 每个方向用 2–3 句话说明：它押注哪种理解，核心界面是什么。

只输出 JSON：[{"name": "...", "bet": "..."}, ...]"""

BUILD = """下面是一场产品讨论的实时转录：

<transcript>
{transcript}
</transcript>

请按这个方向做一个可交互的产品原型：
<direction>{name}：{bet}</direction>

要求：
- 单文件 HTML，可以用 Tailwind CDN，不依赖后端。
- 用逼真的假数据，主要按钮和页面切换要能点。
- 讨论里没说清的地方，按这个方向的理解自行补全。
- 以 <!DOCTYPE html> 开头，只输出 HTML，不要任何解释。"""

UPDATE = """下面是一场产品讨论的实时转录，以 [反馈] 开头的是用户直接对原型提的意见：

<transcript>
{transcript}
</transcript>

这是当前原型：
<current_html>
{html}
</current_html>

{feedback_line}

请输出更新后的完整 HTML：
- 体现讨论里新出现的想法和所有 [反馈]，越新的内容优先级越高。
- 讨论里被明确否掉的东西要去掉。
- 没涉及的部分保持原样，不要重新设计。
- 如果没有值得改的，只输出 NO_CHANGE。
- 否则以 <!DOCTYPE html> 开头，只输出 HTML，不要任何解释。"""


def fill(template: str, **values: str) -> str:
    """一次性替换 {name} 占位符；填进去的内容（转录、HTML）不会被再次替换。"""
    return re.sub(r"\{(\w+)\}", lambda m: str(values.get(m.group(1), m.group(0))), template)
