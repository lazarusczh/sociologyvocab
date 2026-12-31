# 学者卡牌数据底稿 v0.2：教材重要度、引用数据与五张卡包草案

> **阅读提示（2026-12-30 更新）**：本报告是合著按个人拆分、旧 **222** 人口径下的 v0.2 历史快照。合著按词库原条目整体成卡后，现行口径为 **194 张**（165 单人 + 29 合著团队，UR 10 / SR 29 / R 49 / N 58 / C 48），候补 21 张后规划为 **215 张**；最新数字与决策见 [学者收藏卡系统规划.md](学者收藏卡系统规划.md) 与 `importance-draft.json` v0.3。下文涉及 222、旧档位与旧概率的数字请勿当作现行值。

> 目标：把词库里全部学者整理成可做卡牌图鉴的卡池，并用“教材正文出现页数 + 学术被引量”给出一个可检查的**重要度**草案，而不是只用 OpenAlex 总被引量制造一个“稀有度”榜单。  
> 本轮不接线上应用、不改词库源数据、不生成卡面/美术素材。v0.1 的纯引用版草案仍保留为历史对照。

## 1. 这次产出了什么

| 文件 | 用途 |
|---|---|
| `scholar-master.json` / `.csv` | 主数据：222 位/组人物的归并、词条归属、OpenAlex 作者、引用量、匹配状态与人工核对记录 |
| `textbook-mentions.json` | 三本 9699 教材的正文页出现统计：每人每本书的完整姓名页、姓氏页、消歧页、安全页数、首次出现页与印刷页码 |
| `textbook-index-mentions.json` | 课程书与 Haralambos 书末人名索引的解析结果（辅助核对，不作为重要度得分） |
| `importance-draft.json` | **v0.2 主交付**：222 人全部入池的综合分、百分位、五档配额、44 人高重要度名单、卡包规则与概率 |
| `importance-draft.csv` | 同上的一行一人表格，便于在 Excel / 表格里检查与筛选 |
| `scholar-review.json` | 身份归属等仍需知道的问题（如 `Pearce et al.`） |
| `normalization.json` | 可重跑的人工规则：别名、排除项、人工确认作者 ID、跳过原因 |
| `build-scholar-master.mjs` | 主表生成脚本（OpenAlex 查询有本地缓存） |
| `parse-index.mjs` | 索引解析脚本：修正 PDF 页偏移，支持省略范围写法，输出印刷页与 PDF 页 |
| `analyze-textbooks.mjs` | 正文提及统计脚本 |
| `build-scholar-importance.mjs` | **新增**：重要度草案与卡包概率生成脚本 |
| `rarity-draft.json` / `.csv` | v0.1 的 200 人纯 OpenAlex 引用版草案，保留作历史对照 |
| `openalex-*-audit.json`、`openalex-*-cache.json` | 同名排查证据与查询缓存 |

## 2. 一句话结论

词库有 **239 条学者类词条**，归并后是 **222 位/组人物**，另有 13 个机构或占位条目单独排除。v0.2 把 **全部 222 位**放进同一卡池：重要度综合分 = **60% 教材正文核心度百分位 + 40% OpenAlex 作者被引百分位**。其中 200 位有可用引用档案，另外 22 位引用缺失或档案有瑕疵，**不剔除、不补零**，引用百分位暂按 0.5 中性处理并逐人标记；教材分照常使用。  
必须说清楚：**教材页数不是“教材引用次数”，OpenAlex `cited_by_count` 是作者全部可索引作品的总被引，也不是“学术期刊被引量”或“教材里的被引次数”。** 本报告做的是抽卡设计用的近似重要度，不是学者等级，也不是学生认知稀有度。

## 3. 数据盘点

| 指标 | 数量 |
|---|---:|
| 词库学者类词条 | 239 |
| 归并后人物 | 222 |
| 被排除的机构/项目/占位条目 | 13 |
| OpenAlex 自动匹配且已抽查 | 127 |
| 人工确认作者 ID | 78 |
| 有作者档案合计 | 205 |
| 其中引用档案 `standard` 且可用于 v0.2 引用分 | 200 |
| 没有可靠引用数据 | 17 |
| 有引用数字但档案质量异常 | 5 |
| v0.2 重要度卡池 | **222（全员）** |

13 个排除项包括 APA、ASA、Glasgow University Media Group、Pew Research Centre、World Bank、Resource unknown 等；完整列表在 `scholar-master.json` 的 `excluded`。

### 3.1 匹配状态

- `auto` 127：姓名精确匹配到搜索首位，并且已用 OpenAlex 主题/代表作做了抽查。
- `confirmed` 78：人工指定作者 ID，并用主题或代表作确认过，不依赖搜索首位。
- `skipped` 11：有可靠理由暂不匹配（无干净档案、同名混并、或身份未定）。
- `not_found` 6：OpenAlex 没有找到此人的作者档案。

v0.1 已逐人排查同名并修正多处错误（如 Albert Cohen、Stanley Cohen、George Herbert Mead、Paul Willis 等），完整对照见 `scholar-master.json`、`normalization.json` 与 `openalex-*-audit.json`。

### 3.2 需要谨慎解读的五份引用档案

这 5 位在 OpenAlex 有被引数字，但数字不能直接作为引用分；在 v0.2 里教材分照常算，引用分按 0.5 中性填补，并在 `importance-draft.json` 标 `citation_missing=true`。

| 人物 | OpenAlex 被引 | 质量标记 | 问题 |
|---|---:|---|---|
| David Morley | 81 | `incomplete` | OpenAlex 没把 `Family Television` 等专著完整归到该档案，被引被低估 |
| Kate Bell | 15 | `incomplete` | 档案只覆盖少量劳动力市场作品 |
| Douglas Murray | 293 | `contaminated` | 档案混入军事/法律同名作品 |
| Paul Connolly | 11,272 | `contaminated` | 教育/种族研究作品可确认，但混入大气科学同名学者 |
| Herbert Hyman | 4,279 | `partial` | 社会调查方法学者，档案混入少量同名化学作品 |

### 3.3 没有引用数据的 17 位

**跳过匹配（11）**：Chris Edwards、Gregory McCabe、John Whale、Kate Reynolds、Michael Anderson、Michael Ward、Paul Henderson、Paul Kennedy、`Pearce et al.`、Richard Rhodes、Timberly Martin。  
其中 `Pearce et al.` 还涉及身份归属：原文只写“Pearce et al.”，无法确认与 Diane Pearce 是同一人。

**OpenAlex 未找到（6）**：Cyndi Tebbel、Eirene Mitsos、Freddy Gray、Marfa Ines Taboas-Pais、Marie Ruge、Owen Spencer-Thomas。

这 22 位（上述 17 位 + 5 份异常档案）在 v0.2 都保留在卡池中；缺失的是引用证据，不是教材出现记录。

## 4. 教材正文提及统计

### 4.1 页码修正：PDF 页序与印刷页码

教材 JSONL 里的 `page` 是 PDF 页序号，不是书上的印刷页码。核对页眉页脚后，三本书统一为 **印刷页 = PDF 页 − 7**：

- 课程书：PDF 327 = 印刷 320，PDF 17 页眉为 10；
- Haralambos：PDF 146 页脚为 139；
- 旧版 Livesey：PDF 10 页眉为 3。

`parse-index.mjs` 与 `analyze-textbooks.mjs` 都已按此输出 `printed_page` / `first_printed_page`，索引还输出 `pdf_pages`。书籍内容页按 PDF 页界定为：课程书 [1, 296]、Haralambos [1, 628]、旧版 [1, 304]，排除书末索引、参考文献与术语表。

### 4.2 匹配规则与加权

`textbook-mentions.json` 的 `safe_pages` 是“可归给该学者的正文页数”，同一页多次出现只计 1 页：

- 姓在主表内唯一且不是常见英文词 → 统计姓氏整词出现页；
- 否则 → 完整姓名页 ∪ 姓氏前后 100 字符内出现其名字词的页；
- Kingsley Davis、James W. B. Douglas、Paul Kennedy 三位带消歧指纹；
- 常见词/姓氏表已补入 `islam`、`standing`、`hooks`、`whale` 等，避免把 `whale meat` 当成 John Whale；
- 多重音符号、连字符姓、OCR 噪声做了折叠与容错。

**教材核心度加权页数**：

`w = 课程书 safe_pages × 1.0 + Haralambos safe_pages × 1.0 + 旧版 Livesey safe_pages × 0.5`

旧版只占 0.5，是因为它属于早期版本，与现行课程书/教材内容重叠较多；降权后仍保留其参考价值。**索引不参与计分**：Haralambos 的 Parsons、Giddens 等主条目下还有大量子条目，当前索引解析不合并子条目，会显著少计；索引可作为之后的精确批注来源。

教材核心度前 10（加权页；括号为课/哈/旧三本安全页）：

| 姓名 | 加权页 | 三本页数 | 综合名次 |
|---|---:|---|---|
| Émile Durkheim | 45.5 | 13 / 27 / 11 | #7 UR |
| Talcott Parsons | 42.5 | 11 / 25 / 13 | #4 UR |
| Max Weber | 41 | 14 / 21 / 12 | #6 UR |
| Pierre Bourdieu | 27.5 | 7 / 17 / 7 | #1 UR |
| Anthony Giddens | 27 | 4 / 20 / 6 | #2 UR |
| Louis Althusser | 19.5 | 11 / 4 / 9 | #11 UR |
| Samuel Bowles | 19 | 6 / 11 / 4 | #5 UR |
| Herbert Gintis | 19 | 6 / 11 / 4 | #8 UR |
| Paul Willis | 19 | 3 / 11 / 10 | #44 SR |
| Becky Francis | 18 | 2 / 14 / 4 | #17 SR |

### 4.3 索引解析结果（辅助）

`parse-index.mjs` 修复了两种页码写法：省略范围（如 “146-52” → 146..152、“261-2” → 261..262）与页码偏移，重跑后：

- 课程书：解析 787 条索引条目，命中主表 38/222 位；
- Haralambos：解析 1,757 条索引条目，命中主表 93/222 位。

索引 top：课程书 Parsons 7 页、Durkheim 6 页；Haralambos Giddens 7 页、Bourdieu 7 页、Parsons 7 页。索引页码范围偏窄且不覆盖旧版，因此只用于后续批注，不进入 v0.2 得分。

### 4.4 自动计数的噪声

自动方法在几十位高频学者上表现合理，但仍会混入同姓学者或普通词，报告不掩盖这一点：

- **Francis**：混入 Francis Fukuyama（Haralambos p507）与 Francis Loh Kok Wah（p36）， Becky Francis 的页数略被高估；
- **Becker**：混入 Gary Becker（课程书 p113、旧版 p138 的 Becker et al. 1977 婚姻稳定研究）；其余 Howard Becker 页正常；
- **Mead**：旧版 p151–152 的 Margaret Mead（萨摩亚研究）被计入 George Herbert Mead；
- **Chambers**：课程书 p226 的 “echo chambers” 被计入 Deborah Chambers；
- **Murdock**：课程书/旧版 p217/259 的 “Murdock and Golding (1977)” 媒体研究被计入 George Murdock；
- **Katz**：旧版 p23 的 Katz-Gerro 与 p154 的另一位 Katz 被计入 Elihu Katz；
- **Michael Anderson / Freddy Gray / Timberly Martin** 等采用保守规则后安全页为 0 或极低，属于“可能漏计”而不是“确定不重要”。

因此 `w` 更适合叫“正文出现页近似值”。若后续要在卡面上展示精确“教材页码证据”，需要逐条人工核对这些高频学者的命中。

## 5. v0.2 重要度评分与分档

### 5.1 评分规则

对 222 位全员分别计算：

1. **教材百分位 `textbook_percentile`**：用加权页数 `w` 在 222 人中排名，并列取组中位百分位，最低 0、最高 1；
2. **引用百分位 `citation_percentile`**：只用 200 位 `standard` 档案，取 `log10(1 + cited_by_count)` 在 200 人中排名，并列同样取组中位百分位；
3. 引用缺失/异常的 22 位，`citation_percentile_used = 0.5`，并标记 `citation_missing=true`；
4. **综合分**：`score = 0.6 × textbook_percentile + 0.4 × citation_percentile_used`；
5. 按 `score` 降序，同分依次按教材加权页数降序、被引量降序、姓名排序；用最大余数法按 5% / 15% / 25% / 30% / 25% 分入 UR / SR / R / N / C。

为什么缺失引用用中性 0.5，而不是 0 或剔除：0 会把“还没查到”直接当作“学术影响最低”；剔除则会让 22 位从卡池消失，或只按教材单轴排名。试验中若缺失者只用教材百分位，Paul Kennedy（教材加权 15 页）会因教材分很高而跃到前列，超过 Durkheim——这显然把“引用证据缺失”误当成了高影响。0.5 是中性默认假设，不是声称他们引用位于中位；补齐数据后需要重算。

### 5.2 档位结果（222 人）

| 档位 | 游戏标签 | 人数 | 池中占比 | 综合分范围 | 教材加权页范围 | 引用缺失人数 |
|---|---|---:|---:|---|---|---:|
| UR | 传说 | 11 | 4.95% | 0.8698 – 0.9898 | 8 – 45.5 | 0 |
| SR | 史诗 | 33 | 14.86% | 0.7418 – 0.8684 | 4 – 19 | 1 |
| R | 稀有 | 56 | 25.23% | 0.5390 – 0.7382 | 2 – 16.5 | 2 |
| N | 普通 | 67 | 30.18% | 0.2950 – 0.5383 | 1 – 7 | 4 |
| C | 基础 | 55 | 24.77% | 0.0148 – 0.2950 | 0 – 2 | 15 |

> 注：N 与 C 的边界出现同分（#167 Chris Edwards 与 #168 Cyndi Tebbel 综合分均为 0.2950，引用分同为中性 0.5），按“教材加权页、被引量、姓名”的既定并列规则拆开，因此两档显示范围在 0.2950 处重叠是并列拆分的正常结果。

> 高重要度 = UR + SR = **44 人**，占卡池 **19.82%**。档位名沿用抽卡草案的 UR/SR/R/N/C 与“传说/史诗/稀有/普通/基础”，只表示本数据口径下的梯度，不代表学者价值高低或教学必背顺序。

**UR 11 位**：Pierre Bourdieu、Anthony Giddens、Ulrich Beck、Talcott Parsons、Samuel Bowles、Max Weber、Émile Durkheim、Herbert Gintis、Manuel Castells、Howard Becker、Louis Althusser。

**SR 33 位**：Noam Chomsky、Ann Oakley、Howard Gardner、Basil Bernstein、Albert Bandura、Becky Francis、Robert Merton、George Herbert Mead、Jean-François Lyotard、David Gillborn、Jean Baudrillard、Raewyn Connell、Judith Butler、Immanuel Wallerstein、Robert Rosenthal、Diane Reay、Arthur Jensen、Thomas Kuhn、André Gunder Frank、Roland Robertson、Peter Saunders、Kingsley Davis、David Harvey、Paul Kennedy、John Goldthorpe、Friedrich Engels、George Murdock、Manfred Steger、William Whyte、Sudhir Venkatesh、Philippe Ariès、Christine Skelton、Paul Willis。

完整 222 人见 `importance-draft.csv`（名次、五档、综合分、教材/引用百分位、加权页、被引量、OpenAlex 链接、引用缺失原因）。

### 5.3 综合前 15 概览

| 名次 | 姓名 | 档位 | 综合分 | 教材加权页 | OpenAlex 被引 |
|---:|---|---|---:|---:|---:|
| 1 | Pierre Bourdieu | UR | 0.9898 | 27.5 | 262,654 |
| 2 | Anthony Giddens | UR | 0.9751 | 27 | 87,853 |
| 3 | Ulrich Beck | UR | 0.9468 | 17 | 66,483 |
| 4 | Talcott Parsons | UR | 0.9430 | 42.5 | 41,370 |
| 5 | Samuel Bowles | UR | 0.9408 | 19 | 47,163 |
| 6 | Max Weber | UR | 0.9363 | 41 | 36,243 |
| 7 | Émile Durkheim | UR | 0.9256 | 45.5 | 27,575 |
| 8 | Herbert Gintis | UR | 0.9207 | 19 | 35,761 |
| 9 | Manuel Castells | UR | 0.8809 | 8 | 66,140 |
| 10 | Howard Becker | UR | 0.8728 | 8 | 52,785 |
| 11 | Louis Althusser | UR | 0.8698 | 19.5 | 15,369 |
| 12 | Noam Chomsky | SR | 0.8684 | 6.5 | 138,315 |
| 13 | Ann Oakley | SR | 0.8615 | 13.5 | 21,050 |
| 14 | Howard Gardner | SR | 0.8568 | 8 | 42,302 |
| 15 | Basil Bernstein | SR | 0.8567 | 12.5 | 20,494 |

Paul Kennedy 是“教材 15 页、综合 #35、SR、引用缺失”的典型例子；他的高位来自教材贡献，引用分只是中性默认值。`importance-draft.json` 每个 `card` 都带有 `citation_missing` 与 `citation_missing_reason`，UI 若以后展示卡牌应明确提示这一点。

## 6. 五张卡包规则与概率（222 人全池）

### 6.1 规则草案

> 每包 5 张。前 4 张在 **222 人全池**中均匀独立抽取（可重复）；如果前 4 张都没有 UR/SR，第 5 张从 **44 位 UR/SR 池**中均匀抽取；否则第 5 张也从 222 人全池均匀抽取。  
> 这样每包必有一张 UR 或 SR（高重要度），即“五张必出高稀有”。

### 6.2 概率与期望

- 前 4 张全部不是 UR/SR 的概率：`(1 - 44/222)^4 ≈ 0.4133`，约 **41.33%** 的卡包会触发第 5 张保底；
- 任何一包至少有一张 UR/SR 的概率：**100%**（由规则保证）；
- 每包高重要度期望张数：**1.3224**（按上表各档期望相加）；
- 各档每包期望张数约为：

| 档位 | 每包期望张数 |
|---|---:|
| UR | 0.3306 |
| SR | 0.9918 |
| R | 1.1570 |
| N | 1.3843 |
| C | 1.1363 |
| 合计 | 5.0000 |

也就是说，平均约 **3 包出一张 UR**（1 / 0.3306 ≈ 3.02），平均每包接近 1 张 SR；保底触发时第 5 张从高重要度池里等概率出 UR 或 SR（池内 11/44 为 UR，约 25% 为 UR、75% 为 SR）。`importance-draft.json` 的 `meta.pack_preview` 另存了固定随机种子 20261229 生成的 3 包示意（仅演示规则，不代表真实抽卡结果）。

若实际游戏改成“不放回抽取”“卡牌权重”“跨包累计保底”“10 连保底”等，概率必须重算；本报告数字只对应上述独立均匀 + 单包保底规则。

## 7. 必须记住的偏差

1. **“重要度”仍是代理指标。** 教材页数衡量“被正文提及的页数”，不是被引频次；OpenAlex 总被引衡量学术影响，不是教材被引。两者合成只是抽卡节奏设计，不能当作学者等级。
2. **作者总被引包含专著、章节等，且对人文社科专著归并较弱。** 很多教材核心人物被引偏低；v0.2 用 60% 教材分修正这一点，但 `w` 本身只是正文出现页近似值。
3. **同名与普通词噪声真实存在。** 第 4.4 节列了高风险同姓混入，报告与数据都不声称逐页精确；如果卡面要展示“教材页码证据”，需要人工复核。
4. **22 位引用缺失/异常按中性 0.5 处理。** 他们的综合位次依赖这个假设；补查或换填补策略会改变名次与档位边界。缺失名单与原因在 `importance-draft.json` 中逐人列出。
5. **OpenAlex 是动态数据。** 引用值为 2026-12-29 快照，之后重抓会改变排序；卡池版本应与快照日期绑定。
6. **教学价值与抽卡体验不是一回事。** UR/SR 名单不等于“学生必须掌握”的顺序；低档位里也有教材未写全名或搜索/解析覆盖不足的学者。
7. **保底规则只解决“至少一张高重要度”。** 重复卡处理、卡包主题、抽到已有卡后的兑换/升星、UR 与 SR 的展示比例都还需要在玩法设计中另定。

## 8. 建议的下一步

1. **先验收 v0.2 名单**：重点看 UR/SR 44 人是否符合你对“重要学者”的直觉，以及 5 档配额是否需要调整（例如 UR 是否 11 人合适）。
2. **补查 22 位引用缺失/异常者**：可以逐人补 OpenAlex 作品、或接受中性假定；若要改单人的引用值得先记录证据，再重跑脚本。
3. **处理高频同姓名单**：若要把教材页码作为卡面卖点，人工核对 Francis、Becker、Mead、Chambers、Murdock、Katz 等命中；否则保留“近似值”标注即可。
4. **再做卡包体感**：用 `importance-draft.json` 的 222 人池模拟 10 包/100 包，检查 UR/SR 体感、重复率与保底触发率；玩法确定后再接应用与卡面。
5. **以后才考虑第二根学生认知轴**：如果有练习正确率/首次接触顺序等数据，可再引入“学生熟悉度”作为独立属性，与现在的“教材+学术重要度”分开显示，避免把一个综合分误读成唯一真相。

## 9. 复现

```powershell
# 先有 scholar-master.json（生成需 app/.dev.vars 的 OPENALEX_API_KEY；有缓存时可加 --no-fetch）
node scholar-cards/build-scholar-master.mjs
node scholar-cards/parse-index.mjs
node scholar-cards/analyze-textbooks.mjs
node scholar-cards/build-scholar-importance.mjs
```

- 引用快照日期：2026-12-29
- 数据源：`app/public/vocab-data.json`（未修改）
- 主表的同名排查材料：`openalex-audit.json`、`openalex-review-audit.json`、`openalex-name-search-audit.json`、`openalex-chosen-work-audit.json`
- 身份待核：`Pearce et al.`（尚未决定是否与 Diane Pearce 合并）
- v0.1 历史产物：`rarity-draft.json` / `rarity-draft.csv`（200 人纯 OpenAlex 引用版，不用于 v0.2 卡包概率）
