---
title: "一次失败的实验：用单图布局编辑模型（MOSS-Image）按框拼出连续视频"
date: 2026-12-12 22:15:00 +0800
categories: [AI, 系统工程]
tags: [moss-image, 视频生成, agent, 扩散模型, blender, 失败复盘]
math: true
mermaid: true
---

此前试过一条路：既然支持布局框输入的图像模型能按对象位置参数精细绘图，那把需求拆成连续分镜与关键帧，让 Agent 算帧间变化、帧数与提示词并并发生成，是不是就能拼出连续视频？

完整跑完实验，结论是否定的。多阶段规划、确定性 Go 编译器、纯绿底抠图合成、CSS 式后期调色、抛体物理计算和 115 个测试场景全跑通了，但核心前提——让单图编辑模型负责跨帧局部动作——始终卡在“锁死变雕像、放开就变脸”。把同一个赛博朋克机器人采访交给完全隔离、连 Blender 都没有的 Coding Agent（`gpt-6.3-astra`），它手写 C++ 光栅器做出的 5 秒成片，几乎在所有观感维度上都压过了整条扩散管线。

### 先看懂四个核心概念

| 概念 | 一句话说明 |
| :--- | :--- |
| **布局框** | 传给图像模型的对象矩形坐标与独立描述，用来限定“画什么、画在哪”。 |
| **潜变量网格** | 扩散模型内部压缩画布的最小方格（本模型为 16×16 像素一格），锁定背景或搬移主体都只能按格对齐。 |
| **逐帧扩散 vs 关键帧贴片（sprite）** | 前者每一帧都让扩散模型重画；后者只画极少数关键帧（如每秒 2 帧）并抠出透明角色贴片（sprite），其余帧由 CPU 按精确坐标贴回静止背景。 |
| **起绘步数** | 4 步加速模型从第几步开始去噪：从第 2 步接着画会继承上一帧前两步定好的轮廓（保长相但难换姿）；从第 0 步纯噪声重画容易换姿，但长相和结构也容易跑偏。 |

---

## 1. 原始设想与第一次纠偏

[MOSS-Image](https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT)（配 4 步加速 LoRA）支持在输入 JSON 中为每个对象指定边界框和独立描述。最初的想法很直接：把一句话需求交给 Agent 拆成分镜和关键帧，再计算帧间位置偏移、帧数和每帧提示词，最后让单图模型按框批量画出来：

```mermaid
flowchart TD
  U["用户输入一句话需求"] --> P1

  subgraph P1["1. Agent 拆解分镜"]
    S1["拆成多个连续分镜"]
    S2["设定角色外观与空场景"]
    S3["规划每个镜头的关键帧与动作"]
    S1 --> S2 --> S3
  end

  subgraph P2["2. 帧间偏移与提示词计算（初版 Agent 算，后改代码算）"]
    C1["计算关键帧位置偏移、框大小与帧数"]
    C2["按帧间变化拼出各帧布局框与提示词"]
    C1 --> C2
  end

  subgraph P3["3. 单图模型生成与拼接"]
    direction TB
    G0["先画一次空背景板"]
    G1["关键帧 1（按框绘图）"]
    G2["关键帧 2（按框绘图）"]
    G3["关键帧 N（按框绘图）"]
    M["合成全部显示帧 + 后期调色，拼成视频"]
    G0 --> M
    G1 --> M
    G2 --> M
    G3 --> M
  end

  P1 --> P2 --> P3
```

落地第一步就先在**第 2 阶段**踩了坑：

1. **让 Agent 直接算坐标偏移会飘**：第一版原型确实让模型直接输出每个关键帧的矩形框、位置偏移和描述。结果 JSON 格式虽然合法，但角色框忽大忽小、移动速度忽快忽慢，相同意图写出的提示词也前后不一致。后来拿 `DeepSeek V4.1 Flash` 和 `gpt-6-astra` 做了 24 轮规划对照，只要空间约束没写成代码检查，仍会出现镜头平移正负号写反、同场景换镜头人物瞬移、两人“面对面”间距在 `-28` 到 `+84` 像素之间乱飘（`gpt-6-astra` 虽收窄到 `12–30` 像素，依然要靠规则兜底）。
2. **因此先把数值计算全部收归代码**：Agent 只输出剧情、固定外观和起止走位意图，每帧的像素偏移、边界框大小、关键帧时刻和提示词全部改由确定性编译器算出，并用代码校验拦住超速、越界、反方向和瞬移。

规划和坐标算准之后，真正的难题才转移到第 3 阶段——单图模型本身的生成效果。

---

## 2. 逐帧抖动与假背景补丁

### 2.1 逐帧扩散：拉高 4 倍帧率照样抖

先试逐帧扩散：每帧把上一帧的角色潜变量移到新位置，从 4 步里的第 2 步重去噪。在 5 秒街景步行测试（672×384）上，按每秒 2 帧生成时，人物水平位置平均偏离计划 **7.2 像素**，且越画越不像第一帧（与第 0 帧的外观相似度掉到 **0.13**，满分 1）；哪怕把生成帧率拉高 4 倍到每秒 8 帧（GPU 算力贵 3.3 倍），位置偏差仍有 **5.8 像素**。

根因在底层网格：16 像素一格的潜变量移动会被强制对齐跳变，框跨格重采样会糊掉主体，模型每帧还会在框内重画背景。

### 2.2 差分抠图：指标满分，画面拖着假街道

改用关键帧贴片（sprite）合成后，扩散模型只画每秒 2 帧关键帧，抠出角色由 CPU 按每秒 24 帧的精确坐标贴回静止背景板。

第一版直接把关键帧与空背景板逐像素做差来抠图。自动评测里所有旧指标全面领先：位置偏差降到 **0.1–0.2 像素**，与首帧的外观相似度涨到 **0.75**，光流残差极低。肉眼一看却露了馅：关键帧提示词没写背景，模型在人物框内自己画了一块绿树橱窗，差分抠图把它连人一起抠出来，人物背着一块矩形假街景滑过街道。假补丁和人刚性同移，光流和跟踪指标根本看不出来。

![旧差分抠图把框内假街景连人一起抠出（左），纯绿底色键消除补丁（右）](https://img.royenheart.com/blog/2026/12/moss-video-failure/diffmatte-vs-sprite.jpg)
*左：差分抠图第 60 帧，身后拖着一块与当前店铺不符的绿树墙面；右：改在纯绿底上生成 sprite 再色键抠出，假背景彻底消失。*

为了拦住这类问题，我们补测了“框外假背景占比”（图中 `halo`，指角色框外一圈被带出杂色的像素比例，越接近 0 越干净）：旧差分抠图高达 **0.26**；改成纯绿底单独画角色再色键抠出后，直接压到 **0.001**。四种方案在 5 秒街景步行上的对比如下：

<figure style="margin: 1.5rem 0;">
  <video controls loop muted playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/walk-left-strategies.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">四策略 24 fps 同屏对比：左上逐帧扩散 2 fps，右上逐帧扩散 8 fps，左下旧差分抠图（可见矩形补丁），右下纯绿底色键 sprite。</figcaption>
</figure>

| 方案（5 秒街景步行，24 fps 显示） | 框外假背景占比（越低越好） | 水平位置偏差 | 与首帧外观相似度（满分 1） | 每秒视频扩散次数 |
| :--- | ---: | ---: | ---: | ---: |
| 逐帧扩散（2 fps） | 0.247 | 7.2 像素 | 0.13 | 5.2 |
| 逐帧扩散（8 fps） | 0.223 | 5.8 像素 | 0.49 | 17.2 |
| 关键帧贴片（旧差分抠图） | 0.260 | 0.1–0.2 像素 | 0.75 | 5.6 |
| 关键帧贴片（纯绿底色键） | **0.001** | 0.1–0.2 像素 | 0.75 | 5.6 |

---

## 3. 周边工程都跑通了

在否定主线前，先把周边短板全部补齐并做了对照验证：

- **115 个场景全量测试**：关键帧抠图提示词里如果残留了“跨过篱笆”“坐在长椅上”这类环境道具词，模型会在绿底上画满地面家具导致首帧失败。把这些环境词剥离后，在 111 个镜头对照测试中挽回了 **82/97（84.5%）** 个失败镜头，原本正常的对照组 **14/14 零退化**，非平移场景的可渲染率从 **64.2%** 提至 **93.8%**。
- **CSS 式图层后期调色**：色调、暗角、颗粒、淡出、运动模糊全部移出提示词，改为 Agent 写分层规则、编译器按时间段与图层就近覆盖生效、合成器按固定顺序执行。把“黄昏”写进提示词会让模型把人物和街景重画一遍（与首帧外观相似度从 `0.75` 掉到 `0.58`，画面抖动从 `0.5` 像素涨到 `1.35` 像素）；改为后期调色后外观基本不变，换风格也不再需要 GPU。

<figure style="margin: 1.5rem 0;">
  <video controls loop muted playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/dusk-post-vs-prompt.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">左：CPU 后期调黄昏（画面稳定，外观相似度 0.75）；右：把黄昏写进提示词由 GPU 重绘（人物与街景漂移，相似度掉到 0.58）。</figcaption>
</figure>

- **抛体物理计算 + Go 并行合成**：抛球反弹测试由编译器按重力与弹性系数直接算轨迹，6 次触地帧全部精准命中，球体位置与理论轨迹只差 **0.19 像素**。控制面和 CPU 合成器用 Go 重写并开启 16 核并行后，每帧合成耗时从 Python 的 `70–116 毫秒` 降到 **`4.3–9.1 毫秒`**，输出像素与原版完全一致。

<figure style="margin: 1.5rem 0;">
  <video controls loop muted playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/toss-ball-physics.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">抛体物理测试：弹跳与滚停全由代码直接算轨迹，6 次触地零错帧，轨迹偏差仅 0.19 像素。</figcaption>
</figure>

轨迹、抠图、调色、合成速度全修通后，剩下的问题无可回避：**人物像一张僵硬的纸片在街上平移**。

---

## 4. 死胡同：4 步模型的动作与身份冲突

### 4.1 视觉模型看首帧写过渡词：依然冻在迈步

最初怀疑是编译器拼接的提示词太死板，于是接入多模态模型 `gpt-6.3-astra`（测试了 4 档不同推理深度），让它先看第 0 帧记住人物长相，再逐关键帧写出细腻的动作过渡描述。

高档推理确实让人物长相更稳、位置贴得更紧（与首帧的外观相似度从 `0.52` 提到 `0.76`，位置偏差从 `3.7` 像素降到 `1.9` 像素），但四档自动视觉质检全报出同一个硬伤：在 5 秒步行后停步测试里，人物走到 3.5 秒停下后，双腿依然冻在迈步跨开的姿势。

原因在 4 步加速模型本身：画面的大轮廓在前两步就定型了；为保长相而从第 2 步接力去噪，提示词写得再细也撬不动已经焊死的剪影。

### 4.2 部位拆分 + 局部放开重画（6 路对照）

把角色拆成不同部位，切 4 倍放大特写交给独立子 Agent 分别写过渡词，拼成模型的重叠子框，并把同一拆分映到去噪过程：**头与躯干锁住前 2 步保长相，四肢从第 0 步纯噪声重画**。在步行停步测试上用同一底板、同一首帧和同一随机种子做了 6 组对照：

<figure style="margin: 1.5rem 0;">
  <video controls loop muted playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/part-split-6way.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">步行停步 6 路对照（视频标签 V0–V5 对应下表，重点看 3.5 秒停步后的双腿）：只有锁头放肢的 V3 / V4 真正并脚站直。</figcaption>
</figure>

| 方案（视频标签） | 提示词与子框 | 去噪锁定方式 | 与首帧外观相似度 | 位置偏差 | 肉眼检查（迈腿 / 摆臂 / 停步站直 / 长相一致） |
| :--- | :--- | :--- | ---: | ---: | :--- |
| 基线（`V0`） | 固定模板，单框 | 全身锁前 2 步 | 0.46 | 4.0 像素 | 否 / 否 / 否 / 是 |
| 仅拆提示词（`V1`） | 3 部位拼合，单框 | 全身锁前 2 步 | 0.59 | 2.7 像素 | 否 / 是 / 否 / 是 |
| 拆提示词 + 多子框（`V2`） | 3 部位 + 4 重叠子框 | 全身锁前 2 步 | 0.62 | 2.5 像素 | 否 / 是 / 否 / 是 |
| 全局少锁一步（`V5`） | 3 部位，单框 | 全身只锁第 1 步 | **0.71** | **2.1 像素** | 否 / 是 / 否 / 是 |
| 锁头放肢 + 单框（`V3`） | 3 部位，单框 | 头躯干锁 2 步，四肢重画 | 0.48 | 5.9 像素 | 是 / 是 / 是 / 否 |
| 锁头放肢 + 多子框（`V4`） | 3 部位 + 4 重叠子框 | 头躯干锁 2 步，四肢重画 | 0.51 | 5.4 像素 | **是 / 是 / 是 / 是** |

纯改提示词（`V1/V2`）或全局少锁一步（`V5`）都打不破迈步惯性，只有同时“拆子框 + 锁头放肢”（`V4`）才保住长相并走出停步站直。

### 4.3 换成通用部位拆分：跨三类题材露出天花板

不能把“头、手、脚”写死在程序里，否则换成飞鸟或机器人就失效。于是改成让模型看第 0 帧自己划分部位：哪块保持不动当基准、哪几块怎么联动、谁压在谁前面、各自占什么区域和配色；生成时再把需要动的格子从基准区域里挖掉放开重画，不针对任何物种写特例。在云端 GPU 上跨三类完全不同的主体实测：

**1. 赛博朋克机器人受访**（自动拆出机身基准 + 眼嘴 + 左/右臂手，锁定区域占主体面积的 39%）

![赛博机器人基线与通用部位拆分对比](https://img.royenheart.com/blog/2026/12/moss-video-failure/generic-robot-zoom.jpg)

<figure style="margin: 1.5rem 0;">
  <video controls loop muted playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/generic-robot-ab.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">左：基线（全程冻结，外观相似度 0.89）；右：通用拆分（外观相似度降到 0.66，双手五指交替比划且开口，但眼嘴放开重画后脸型漂移成了扁平面罩）。</figcaption>
</figure>

**2. 疾飞的燕子**（自动拆出躯干基准 + 远/近翼 + 分叉尾，锁定区域仅占 9%）

![飞燕基线与通用部位拆分对比](https://img.royenheart.com/blog/2026/12/moss-video-failure/generic-swallow-zoom.jpg)

<figure style="margin: 1.5rem 0;">
  <video controls loop muted playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/generic-swallow-ab.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">左：翅膀冻在上方刚性滑行；右：第 68 帧实现完整下扑扇翅，但下扑的翼尖碰到外框底边被裁切。</figcaption>
</figure>

**3. 步行停步少年**（自动拆出帽衫基准 + 袖手 + 腿膝 + 白球鞋，锁定区域被挖到只剩 11%）

![步行停步基线与通用部位拆分对比](https://img.royenheart.com/blog/2026/12/moss-video-failure/generic-walkstop-zoom.jpg)

<figure style="margin: 1.5rem 0;">
  <video controls loop muted playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/generic-walkstop-ab.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">左：结尾不停步；右：侧身手臂框覆盖躯干全宽，将原本就窄的锁定区域挖到只剩 11% 的头发格子，导致第 12 / 108 帧头部畸变。</figcaption>
</figure>

单图扩散没有时间注意力和持久几何状态：锁紧了动不了，松一点就随时改绘，且动作本质仍是每秒 2 帧的硬切。

---

## 5. 同一场景交给 Codex 从零生成（4 路对照）

把同一个 5 秒赛博朋克机器人采访交给 4 路并行的 Codex Agent（`gpt-6.3-astra` 高推理档），环境权限逐级放开：

- **方案 A（图中 Track A，纯隔离）**：空目录，看不到本项目，禁用 Blender、GPU 扩散与联网下载。
- **方案 B（图中 Track B，本地 Blender）**：允许本机 Blender 4.5 + RTX 2060 显卡渲染，禁止下载。
- **方案 C（图中 Track C，不隔离）**：放开本机全部已有工具（Blender、PyTorch、OpenCV、FFmpeg、Godot、本地语音合成等），禁止新下载。
- **方案 D（图中 Track D，不隔离 + 允许下载）**：同 C，允许自行下载趁手的开源工具或模型。

四路里没有一路调用扩散模型。方案 C 盘点完本机环境后直接写明理由：“这一短镜头需要精确控制 11 个音节、几次眨眼和手势之间的关系，选用可逐帧重现的动画流程。”

![赛博朋克机器人采访 6 路第 1.5 秒同屏对照](https://img.royenheart.com/blog/2026/12/moss-video-failure/cyber-robot-6way-frame.jpg)

<figure style="margin: 1.5rem 0;">
  <video controls loop muted playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/cyber-robot-6way.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">6 路同屏对比（5 秒，24 fps）：上排为扩散基线、扩散通用部位拆分、方案 A 纯隔离手写 C++ 光栅器；下排为方案 B Blender、方案 C 不隔离混合、方案 D 神经配音 1080p。</figcaption>
</figure>

| 方案 | 环境约束 | 核心做法 | 输出规格 | 总耗时 | 成片亮点与问题 |
| :--- | :--- | :--- | :--- | ---: | :--- |
| 扩散基线 | 云端 GPU 跑 MOSS-Image | 空背景板 + 10 关键帧 sprite（锁前 2 步） | 672×384，无声 | 82 秒 | 画风锐利，但几乎静止如雕像 |
| 扩散通用拆分 | 同上 + 自动部位拆分 | 自动拆 4 部位 + 局部放开重画 | 672×384，无声 | 约 195 秒 | 手和嘴动起来了，但脸型漂移 |
| **方案 A（纯隔离）** | 无 Blender / 无 GPU / 无下载 | **手写 C++ CPU 3D 光栅器** + 反向运动学手臂 + 4K 缩 720p 抗锯齿 + 音素口型 | 720p，英文配音 + 飞车音效 | **8.5 分钟** | 全程 24 fps 连贯手势与口型，纯 CPU 出片 |
| **方案 B（Blender）** | 本机 Blender + 2060 显卡 | 112 座 3D 塔楼 + 40 辆飞车 + 9 根骨骼驱动 + 11 组面部表情变形 + 光晕 | 720p，英文配音 | 16.5 分钟 | 嘴部最大开口 50 像素、手掌摆动约 250 像素，反光与质感极锐利 |
| **方案 C（不隔离）** | 本机全工具，无下载 | **Blender 高清透明前景 + 2D 分层城市与全息水母**（主动放弃扩散） | 720p，普通话合成配音 | 16.5 分钟 | 口型开合与台词同步相关度 **0.983**（满分 1） |
| **方案 D（+下载）** | 同 C + 允许下载 | 同 C + **仅下载 159 MB 中文神经语音模型（MeloTTS）** | **1080p**，自然中文神经配音 | 15.4 分钟 | 口型开合与声音同步相关度 **0.999**（满分 1），自然中文对白 |

最极端的两段独立成片（含原声配音与飞车音效）：

<figure style="margin: 1.5rem 0;">
  <video controls loop playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/codex-track-a-isolated.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">方案 A（纯隔离、纯 CPU）：手写 C++ 光栅器 + 反向运动学手臂 + 英文对白 “This city never sleeps. Neither do I.” + 飞车掠过音效。</figcaption>
</figure>

<figure style="margin: 1.5rem 0;">
  <video controls loop playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/codex-track-d-download.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">方案 D（下载 159 MB 中文神经语音，网页压制 720p，原片 1080p）：Blender 透明前景 + 2D 分层雨夜城市 + 中文对白 “你听，整座城市，都在呼吸。”（口型同步相关度 0.999）。</figcaption>
</figure>

---

## 6. 结论

1. **位置框不是运动学**：边界框只能框定矩形区域，管不了关节、遮挡、透视和口型。没有时间注意力的单图采样器，并发生成会帧帧抽卡，潜变量接力锁死就变雕像、放开就改绘。
2. **确定性与随机生成的职责放反了**：整趟实验里真正稳住的全是代码算出来的部分（抛体轨迹、后期调色、Go 合成，以及方案 A–D 的骨骼动画与音素口型）。方案 C 和 D 在没见过本项目的情况下，独立收敛到了相同的“2D 分层背景 + 透明前景 + 后期合成”结构，只是把前景动作交给了确定性引擎。
3. **纯代码也有硬边界**：四路 Codex 全部自动规避了写实或动漫拟人头雕，全做成“方形电视头 + OLED 屏幕脸”。程序化几何擅长硬表面与机械，换成人脸微表情、毛发动物或手绘水彩就会退化成几何积木；而且单 5 秒镜头耗 8.5–16.5 分钟写一次性脚本，离通用流水线还很远。

“用生成模型产静态资产或 3D 网格，再交由代码与引擎驱动”属于另一套课题。针对最初“单图布局编辑模型 + Agent 算提示词并发拼视频”的设想，本轮实验已充分证伪，到此止损归档。

---

## 附录：方案 B 与方案 C 成片

<figure style="margin: 1.5rem 0;">
  <video controls loop playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/codex-track-b-blender.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">方案 B（本机 Blender 4.5 + RTX 2060 显卡渲染）：112 座建筑 + 40 辆飞车 + 9 根骨骼驱动 + 英文对白 “At night? That's when the city starts to dream.”。</figcaption>
</figure>

<figure style="margin: 1.5rem 0;">
  <video controls loop playsinline preload="metadata" style="width:100%; border-radius:8px; background:#0d1117;" src="https://img.royenheart.com/blog/2026/12/moss-video-failure/codex-track-c-unisolated.mp4"></video>
  <figcaption style="text-align:center; color:#8b949e; font-size:0.9em; margin-top:0.4rem;">方案 C（完全不隔离，无新下载）：Blender 高清透明前景 + 2D 分层城市与全息水母 + 普通话合成对白 “这座城市，从不休眠。我也是。”（口型同步相关度 0.983）。</figcaption>
</figure>
