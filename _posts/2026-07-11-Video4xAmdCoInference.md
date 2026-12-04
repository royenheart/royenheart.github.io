---
title: "面向消费级 AMD AI PC 的视频增强 GPU+NPU 异构协同推理技术报告"
date: 2026-07-11 14:50 +0800
categories: [AI]
tags: [插帧, 超分, NPU]
---

> **摘要（Abstract）**：本文报告在消费级统一内存 APU 平台（AMD Ryzen 7 8845H，集成 RDNA3 Radeon 780M 核显与 XDNA1 `NPU Phoenix`，可用共享内存约 `13.9 GB`）上构建并评估视频增强异构协同推理原型系统 `video4x` 的架构设计与实证结果。系统面向 Windows + Ryzen AI 运行时，针对视频插帧（RIFE v4.26）与视频超分（Real-ESRGAN）的算子与访存不对称性实施子图级异构拆分，将规整密集卷积卸载至 VitisAI NPU，将不规则网格重采样与空间上采样保留于 DirectML iGPU。针对初版部署中 `VitisAIExecutionProvider` 面对 FP32 计算图发生静默 CPU 回退的典型失效模式，本文引入基于 AMD Quark 的对称二次幂 **XINT8 静态量化**（`NonOverflow` 低内存校准）、独立子进程与正式会话双阶段 `xrt-smi` 硬件提交核验、强指纹磁盘编译缓存及 DXCore + 原生 PDH 低开销遥测。在 `RealESRGAN_x2plus`（$256\times 256$ 固定 Tile，主干 347 层卷积）基准上的实测表明：主干模型体积由 `66.6 MB` 压缩至 `17.9 MB`（`3.72×`），单 Tile 主干延迟由静默回退态的 `1,479.4 ms` 降至 `116.9–118.4 ms`（提速 **`12.5×–12.6×`**，较 780M DirectML FP32 基线 `154.7 ms` 提速 **`1.31×`**），端到端协同延迟稳定在 `150.0 ms/tile`（合成测试图对比 DML FP32 `PSNR = 29.45 dB`）；磁盘缓存将启动开销由首次编译 `334.03 s` 降至 `3.59–3.64 s`（**`92×`**）；稳态下实现 **80.7%–100.0% 进程级 NPU** 与 **15.5%–24.6% iGPU** 真实并发占用（`xrt-smi` 报告 4/5 Columns 活跃、`562 MB` 共享内存、`544 GOPS`），遥测主线程读取耗时低于 `30 μs`。
>
> *说明：相关原型实现为私有实验仓库，本报告聚焦系统机制、定量实验数据与消费级 AI PC 异构部署范式，于 2026-11-25 完成量化卸载修复与全量硬件复测修订。*

![图 1：RealESRGAN_x2plus 单 Tile 延迟拆解与磁盘编译缓存加速](/assets/img/posts/video4x/fig1_sr_latency_breakdown.svg)
_图 1：`RealESRGAN_x2plus`（$256\times 256$）在 AMD Ryzen 7 8845H 上的核心性能对比。(a) 启用 Quark XINT8 量化与硬件提交核验后，NPU 主干延迟较静默回退态降低 $12.6\times$，并超越 780M DirectML FP32 基线；(b) 持久化编译缓存将冷启动耗时由 $334.03\text{ s}$ 压缩至 $3.62\text{ s}$（$92\times$）。_

---

## 1. 引言（Introduction）

现代端侧视频增强通常由**视频插帧（Video Frame Interpolation, VFI）**与**视频超分辨率（Video Super-Resolution, SR）**两类计算密集型算子串联组成：给定相邻帧 $(I_0, I_1)$ 与目标时刻 $t \in (0, 1)$，插帧网络学习时间域非线性映射 $f_\theta: (I_0, I_1, t) \mapsto I_t$ 以提升运动连贯性；超分网络则学习空间域高频重建映射 $g_\phi: I_{LR} \mapsto I_{HR}$ 以恢复退化细节。两者串联时存在明确的算力-显存权衡：先插帧后超分（$\text{VFI} \rightarrow \text{SR}$）在低分辨率空间约束了光流估计的显存峰值，但使超分帧数翻倍；先超分后插帧（$\text{SR} \rightarrow \text{VFI}$）则在高分辨率下提供更精细的运动边界，但导致光流金字塔带宽需求成倍增长。

随着集成 CPU、iGPU 与专用神经网络处理器（NPU）的统一内存 APU 在消费级 AI PC 中普及，仅依赖单一加速器执行整条视频增强管线会造成显著的硬件资源闲置与访存瓶颈。然而，在 Windows + AMD XDNA1（Phoenix / Hawk Point）生态下实现真实有效的 GPU + NPU 异构协同面临三项核心系统约束：

1. **静态编译与动态访存的结构冲突**：XDNA1 空间数据流阵列强依赖静态张量形状与整型数据通路，而 VFI 中的双向光流重采样（`GridSample` / Warp）与 SR 中的任意分辨率整帧处理天然包含不规则随机访存或变长输入。
2. **框架级 EP 状态与硬件执行的静默解耦**：ONNX Runtime（ORT）在将未量化 FP32 模型挂载至 `VitisAIExecutionProvider` 时，会话构造仍报告成功且首位 Provider 仍为 VitisAI，但图分区器在内部将全部算子静默回退至 CPU，导致耗时恶化且 NPU 零负载。
3. **离线编译摊销、内存工作集与监控侵入性**：深层残差网络面向 XDNA1 的离线编译耗时长达数分钟，且长视频超分在统一内存平台极易触发内存峰值溢出，高频子进程监控亦会反向干扰推理吞吐。

针对上述问题，本文在 Ryzen 7 8845H 平台上设计并实证了 `video4x` 异构协同推理原型，核心贡献归纳如下：

- **微架构亲和的子图拆分与精度边界划分**：对 Practical-RIFE v4.26 与 Real-ESRGAN 实施算子级子图切分，在 RIFE 后段实施 `Conv`/`ConvTranspose` 选择性量化以保护光流坐标精度，在 Real-ESRGAN 主干实施 Quark 对称二次幂 XINT8 静态量化（`NonOverflow` 低内存校准）并将上采样与偶相位分块重建保留于 DirectML iGPU。
- **Fail-Closed 硬件提交核验与强指纹缓存体系**：以独立子进程探针与正式会话首次推理的 `xrt-smi` AIE 提交/完成增量作为准入判据，结合运行期禁用回退与覆盖模型外部权重、设备家族及驱动版本的强指纹磁盘缓存，消除静默 CPU 回退并实现秒级复载。
- **端到端系统实证与非侵入式遥测分析**：在真实 Windows 11 主机上系统量化了从 NPU 基础通路、共享内存尺度、算子量化覆盖率到端到端异构吞吐的全链路指标，并基于 DXCore + 原生 PDH 英文计数器验证了低于 `30 μs` 采样的真实 GPU + NPU 并发负载。

---

## 2. 异构软硬件栈与负载映射分析

### 2.1 AMD 异构计算栈分层

AMD 面向不同计算形态构建了三条软件部署路径（图 2）：数据中心侧以 Linux + [ROCm](https://www.amd.com/en/products/software/rocm.html) / [MIGraphX](https://github.com/ROCm/AMDMIGraphX) 驱动 [CDNA](https://www.amd.com/en/technologies/cdna.html) 加速卡；嵌入式侧以 [Vitis-AI](https://github.com/xilinx/vitis-ai) 与 [mlir-aie](https://github.com/xilinx/mlir-aie) 面向 Versal AI Engine 进行底层数据流编程；消费级 Windows AI PC（如 Ryzen 7 8845H）则以 ONNX Runtime 为统一调度枢纽，向下并行挂载驱动 RDNA3 核显的 **DirectML EP** 与驱动 [AMD XDNA](https://www.amd.com/en/technologies/xdna.html) NPU 的 **VitisAI EP**，并配合 [AMD Quark](https://quark.docs.amd.com/) 完成面向 [Ryzen AI NPU](https://doi.org/10.1109/mm.2024.3423692) 的静态量化。

![图 2：AMD 异构软件栈三条部署路径](https://img.royenheart.com/2026/07/12/9edc23cb.jpg)
_图 2：AMD 跨平台异构软件栈分层与三条部署路径，本文聚焦 Windows AI PC 下 ONNX Runtime 并行调度 DirectML EP（iGPU）与 VitisAI EP（XDNA1 NPU）的协同路径。_

### 2.2 算子微架构亲和性与 EP 工程约束

视频插帧（以 [Super SloMo](https://openaccess.thecvf.com/content_cvpr_2018/html/Jiang_Super_SloMo_High_CVPR_2018_paper.html)、[DAIN](https://openaccess.thecvf.com/content_CVPR_2019/html/Bao_Depth-Aware_Video_Frame_Interpolation_CVPR_2019_paper.html)、[Softmax Splatting](https://openaccess.thecvf.com/content_CVPR_2020/html/Niklaus_Softmax_Splatting_for_Video_Frame_Interpolation_CVPR_2020_paper.html)、[FILM](https://arxiv.org/abs/2202.04901) 及实时基座 [RIFE](https://doi.org/10.1007/978-3-031-19781-9_36) 为代表）与视频超分（沿 [SRCNN](https://mmlab.ie.cuhk.edu.hk/projects/SRCNN.html) $\rightarrow$ [ESRGAN](https://openaccess.thecvf.com/content_ECCVW_2018/papers/11133/Wang_ESRGAN_Enhanced_Super-Resolution_Generative_Adversarial_Networks_ECCVW_2018_paper.pdf) $\rightarrow$ [Real-ESRGAN](https://doi.org/10.1109/ICCVW54120.2021.00217) 演进，社区常见部署栈包括 [Video2X](https://github.com/k4yt3x/video2x)、[ncnn](https://github.com/tencent/NCNN)、[rife-ncnn-vulkan](https://github.com/nihui/rife-ncnn-vulkan) 与 [Flowframes](https://github.com/n00mkrad/flowframes)）在底层呈现显著不同的计算-访存特征。表 1 从硬件微架构与运行期约束出发，建立了算子特征到 Windows 双 EP 的映射准则。

| 评估维度 | DirectML EP（Radeon 780M, RDNA3） | VitisAI EP（Ryzen AI NPU, XDNA1） | 异构算子映射策略 |
| :--- | :--- | :--- | :--- |
| **执行微架构** | 通用 SIMT 图形/计算阵列 + 专用纹理采样单元 | 静态空间数据流 AI Engine 阵列（4×4 / 5 列） | 规则高算术强度卷积映射至 NPU；随机采样留存 GPU |
| **张量形状约束** | 原生支持动态 Shape 与运行时分辨率切换 | 强依赖固定静态 Shape，离线编译绑定尺寸 | RIFE 预设 `736×1280` / `1088×1920`；SR 采用固定 Tile |
| **数值精度通路** | FP32 / FP16 原生高效执行 | XDNA1 CNN 高效卸载依赖对称二次幂 XINT8 QDQ | 坐标/光流/上采样保留 FP32；密集卷积主干量化为 XINT8 |
| **典型瓶颈算子** | 深层 RRDB 卷积易抢占整机显存与图形带宽 | `GridSample`/Warp 及未量化 FP32 子图易触发回退 | 按计算图天然边界切分子图，以硬件契约隔离回退风险 |
| **共享内存机制** | 支持 D3D12 资源与 ORT `IOBinding` | 物理共享 APU 统一内存，跨 EP 需管理锁页槽位 | 结合锁页 `OrtValue` 槽位与逐帧流式 I/O 约束带宽与内存 |

---

## 3. 异构协同推理架构（Heterogeneous Co-Inference Architecture）

### 3.1 总体数据流与编排原则

原型系统 `video4x` 基于 Ryzen AI Software 1.7.1（定制版 `onnxruntime-vitisai` + `DmlExecutionProvider`）与 [AMD Quark](https://quark.docs.amd.com/) 离线量化流水线构建，支持 VFI 与 SR 独立执行或任意顺序串联（图 3）。系统架构遵循三项原则：第一，编解码与像素格式转换交由 CPU 流式管线，并在内存压力最高的超分环节实施 $O(1)$ 单帧工作集流式编解码与临时文件原子提交，防止长视频内存膨胀；第二，依据网络拓扑稳定性实施差异化硬件契约——RIFE 后段因夹杂多轮采样采用**柔性降级契约**，Real-ESRGAN 主干因结构高度规整采用**严格 Fail-Closed 硬件契约**；第三，探测阶段与正式推理会话共享统一编译规格（规范化缓存路径、覆盖 ONNX 外部权重与驱动版本的强指纹及基于 PCI 设备 ID 识别的 APU 目标配置），消除重复离线编译。

![图 3：video4x GPU+NPU 协同推理数据流](https://img.royenheart.com/2026/07/12/7f46c38b.jpg)
_图 3：`video4x` 端到端异构协同推理数据流，展示视频流经预处理后在 DirectML GPU 与 VitisAI NPU 之间的阶段分工与统一内存交互。_

### 3.2 视频插帧协同方案：RIFE v4.26 两阶段拆分与调度

RIFE 采用由粗到细的 IFNet（Intermediate Flow Network）端到端回归中间光流与遮挡掩码，训练期借助特权蒸馏使轻量化学生网络仅凭 $(I_0, I_1, t)$ 完成推理。面向异构加速，原型沿深度方向将 Practical-RIFE v4.26 拆分为两个 ONNX 子图（图 4）：**Stage A** 包含特征编码器与前两个 IFBlock（`block0`、`block1`），偏好链为 `DirectML → CPU`，负责粗光流 `flow`、掩码 Logits `mask`、多尺度特征 `feat`/`f0`/`f1` 及初步重采样帧 `warped_img0`/`warped_img1` 的生成；**Stage B** 包含细化模块 `block2`–`block4` 与融合输出层，偏好链为 `VitisAI → DirectML → CPU`，在后段残差更新光流并迭代更新掩码、完成最终重采样后，按 Sigmoid 加权合成中间帧：

$$
I_t = I_0^{\mathrm{warp}} \cdot \sigma(m) + I_1^{\mathrm{warp}} \cdot \bigl(1 - \sigma(m)\bigr)
$$

![图 4：RIFE split-pipeline 在 Windows 上的执行与回退流程](https://img.royenheart.com/2026/07/12/3f2906f3.jpg)
_图 4：RIFE v4.26 两阶段异构拆分与子进程安全探测流程。_

针对 XDNA1 静态形状与亚像素采样精度要求，RIFE 协同路径引入三项关键机制：

- **精确档位绑定与动态回退**：预先针对 720p 与 1080p 按 32 倍数向上对齐导出 `736x1280` 与 `1088x1920` 两档静态形状模型；推理前输入帧自动 Padding 至 32 的整数倍并按精确尺寸匹配预设档位，未命中预设档位时自动回退至动态计算图并跳过 VitisAI EP。
- **坐标保真型选择性量化与子进程探针**：对 Stage B 量化时严格限定仅针对高算力卷积算子（`Conv`、`ConvTranspose`）插入 QDQ，将光流归一化、采样网格构建与 `GridSample` 保留于 FP32 精度以避免亚像素偏移；初始化阶段在独立子进程中执行试运行并通过 `xrt-smi` 核验硬件提交增量，失败则将 `VitisAI` 从偏好链移除并平滑降级至 DirectML/CPU。
- **时间重叠与空间零拷贝的并发权衡（图 5）**：原型同时实现了跨帧对时间流水重叠（`dual-stream`，在经典路径下以线程池使 $\text{Stage B}(N)$ 与 $\text{Stage A}(N+1)$ 并发重叠）与跨阶段共享缓冲零拷贝（`IOBinding + memory_mode=shared`，预分配双缓冲锁页 `OrtValue` 槽位并将 Stage A 输出指针直连 Stage B 输入，消除帧间中间张量 `numpy` 往返拷贝）。受限于 DirectML 与 VitisAI 并发调用 `run_with_iobinding` 的线程安全约束，启用 `IOBinding` 时系统保持跨阶段零拷贝并将 $\text{A} \rightarrow \text{B}$ 序列化执行，而跨帧对并行重叠在未启用 `IOBinding` 的经典路径下激活。

![图 5：RIFE dual-stream 时间重叠与 IOBinding 共享槽位机制](https://img.royenheart.com/2026/07/12/72886537.jpg)
_图 5：统一内存 APU 上跨帧对流水重叠（`dual-stream`）与跨阶段锁页槽位零拷贝（`IOBinding`）的内存与调度模型。_

### 3.3 视频超分协同方案：Real-ESRGAN 量化主干与严格硬件契约

Real-ESRGAN 沿用 23 块（动漫轻量版为 6 块）RRDB（Residual-in-Residual Dense Block）残差密集主干，计算高度集中于 $3\times 3$ 规则卷积，是典型的算力受限负载。原型将生成器（`x2plus`、`x4plus`、`x4plus_anime`）拆分为**特征主干子图（Body）**与**上采样重建子图（Upsample）**两段异构管线（图 6）：Body 涵盖输入预处理（`x2plus` 执行 $2\times 2$ `pixel_unshuffle`）、`conv_first`、堆叠 RRDB 主干与 `conv_body` 残差连接，输出特征 `feat`；Upsample 涵盖两次最近邻 $\times 2$ 插值与 4 层重建卷积，输出高分辨率切片 `hr`。

![图 6：Real-ESRGAN 异构拆分后端在 Windows 上的执行流程](https://img.royenheart.com/2026/07/12/a64ee8e6.jpg)
_图 6：Real-ESRGAN `Body (VitisAI NPU) + Upsample (DirectML iGPU)` 协同推理架构。_

为彻底根除 XDNA1 平台上的静默 CPU 回退并保障大图分块画质一致性，超分管线建立了三层工程约束：

1. **Quark XINT8 静态量化与低内存校准**：针对固定 Tile 档位（默认 $256\times 256$、$512\times 512$），采用 AMD Quark 对主干实施对称二次幂 QInt8 QDQ 量化（`enable_npu_cnn=True`）。由于 23 块 RRDB 在 `MinMSE` 校准下每样本需缓存约 `2.12 GB` 中间激活而极易触发内存溢出，管线默认采用 `PowerOfTwoMethod.NonOverflow`（4 组合成纹理校准样本，校准阶段仅耗 `9.9 s`），并通过导出清单与模型摘要校验确保量化主干与浮点上采样版本严格匹配。
2. **偶相位对齐分块与硬裁剪拼接**：依据固定 Tile 尺寸与保护边 `tile_pad` 严格计算有效核心区上界，边缘块经 `reflect-pad` 补齐至静态形状；对于采用 $2\times 2$ `pixel_unshuffle` 的 `x2plus` 模型，切片步长与提取边界额外施加 `align=2` 偶相位对齐，确保局部像素重排相位与整图推理等价。切片经 GPU 上采样重建并截断至 $[0, 1]$ 后，硬裁剪去反射填充与重叠保护边，将有效核心区直接拼回高分辨率画布并流式写入编码器。
3. **Fail-Closed 硬件准入闭环（图 7）**：与仅检查 `get_providers()[0]` 的弱校验不同，超分异构模式在初始化阶段经独立子进程执行编译与试运行，并在正式会话中关闭 ORT 运行期自动回退（`disable_fallback()`）且于首次推理核验当前进程在 `xrt-smi` 下的 AIE 提交/完成增量；任一环节未观测到真实硬件提交即显式报错终止，彻底杜绝假阳性 NPU 调度。

```mermaid
flowchart LR
    A["Fixed-Tile ONNX Body"] --> B["Quark XINT8 Static Quant (NonOverflow)"]
    B --> C["Strong Fingerprint (Model + ExtData + PCI ID + Driver)"]
    C --> D["Subprocess Probe (xrt-smi Sub & Comp Delta > 0)"]
    D -->|"Verified"| E["Formal VitisAI Session (disable_fallback + 1st-Run XRT)"]
    D -->|"Zero HW Delta"| F["Fail-Closed Abort (No Silent CPU Fallback)"]
    E -->|"feat (FP32)"| G["DirectML iGPU Upsample (2x Nearest + 4 Conv)"]
    G --> H["Core-Crop Stitch & O(1)-Frame Atomic Encode"]
```
_图 7：Real-ESRGAN 超分异构管线的 Fail-Closed 硬件提交核验与流式执行闭环。_

---

## 4. 实验评估与系统分析（Experimental Evaluation）

### 4.1 实验平台与基准配置

全部硬件验证与性能评测均在本地消费级轻薄本上实测完成，软硬件与基准模型配置如表 2 所示。

| 配置类别 | 具体规格与版本 |
| :--- | :--- |
| **整机与处理器** | ThinkBook 14+，AMD Ryzen 7 8845H（Hawk Point，8C16T Zen 4） |
| **异构加速器** | Radeon 780M iGPU（RDNA3）+ AMD `NPU Phoenix`（XDNA1，PCI `VEN_1022&DEV_1502`，5 Columns，`phoenix/4x4.xclbin`） |
| **系统与共享内存** | Windows 11 Pro（Build 26300），可用共享内存约 `13.9 GB`（27.8 GB 可用内存 / 2） |
| **驱动与运行栈** | AMD `IpuMcdmDriver 32.0.20102.4480`，NPU 固件 `1.5.5.391`，XRT `2.21.0`，Ryzen AI Software `1.7.1` |
| **推理与量化工具** | `onnxruntime-vitisai 1.23.3`（集成 `DmlExecutionProvider`），`amd-quark 0.11rc1` |
| **核心超分基准** | `RealESRGAN_x2plus`（23 个 RRDB 块，主干含 347 层 `Conv` / 共 1,181 个 ONNX 节点），固定 $256\times 256$ Tile |

### 4.2 NPU 基础硬件通路与共享内存尺度特征

在排查超分无 NPU 负载问题之前，首先通过 XRT 原生自检与官方 `quicktest` 小模型（$32\times 32$ 输入）建立硬件健康基线（表 3）。结果显示硬件通路本身完全正常，但在 Windows 任务管理器中呈现出一个容易误判的现象：小模型在 NPU 算力接近满载（`94.8%–95.7%`）时，其共享内存占用仅 `93.2 MB`，相对于 `13.9 GB` 共享内存池仅占 **`0.65%`**，在任务管理器纵轴刻度上表现为一条几乎贴底的直线；而在部署 23-RRDB 规模的 Real-ESRGAN XINT8 主干后，上下文内存跃升至 `562 MB`（`3.95%`），内存曲线才呈现显著抬升。

| 测试项 | 实测性能指标 | 硬件与内存观测 |
| :--- | :--- | :--- |
| **`xrt-smi validate`（延迟自检）** | `84.0 μs`（PASSED） | 验证 AIE 分区驱动与固件低延迟提交通路 |
| **`xrt-smi validate`（吞吐自检）** | `26,732.0 op/s`（PASSED） | 验证 XDNA1 硬件指令队列持续吞吐能力 |
| **`quicktest`（NPU vs. CPU）** | NPU **`382.6 inf/s`** vs. CPU `118.7 inf/s`（**`3.22×`**） | NPU 占用 `94.8%–95.7%`；共享内存 `93.2 MB`（`0.65%` / `13.9 GB`） |

### 4.3 Real-ESRGAN 静默回退诊断、算子覆盖与延迟拆解

围绕 `RealESRGAN_x2plus`（$256\times 256$）主干子图的修复前后对比，以及与纯 780M DirectML FP32 的基线对照如表 4 与图 1、图 8 所示。

| 运行配置 | Body 延迟（ms/tile） | 端到端延迟（ms/tile） | 冷/热启动耗时 | NPU 硬件状态（`xrt-smi`） | 关键量化/对比指标 |
| :--- | :---: | :---: | :---: | :--- | :--- |
| **修复前：FP32 Body + VitisAI EP** | `1,479.4` | — | `99.75 s`（无缓存） | `No hardware contexts`（0 提交） | 静默回退 CPU；任务管理器 NPU 0% |
| **对照组：FP32 Body + DirectML iGPU** | `154.7` | — | — | 运行于 Radeon 780M 核显 | 纯核显 FP32 基线 |
| **修复后：XINT8 Body (NPU) + Upsample (GPU)** | **`116.9–118.4`** | **`150.0`**（含 Upsample `29.5`） | 冷 `334.03 s` / 热 **`3.59–3.64 s`** | **Active**（4 Cols，`562 MB`，`544 GOPS`，0 Err） | 较修复前 **`12.5×–12.6×`**；较 DML Body **`1.31×`**；合成图 PSNR **`29.45 dB`**（MAE `0.0277`） |

![图 8：RealESRGAN_x2plus 主干算子量化覆盖率与模型体积压缩](/assets/img/posts/video4x/fig2_quantization_op_profile.svg)
_图 8：`RealESRGAN_x2plus` 主干子图量化分析。(a) 全图 1,181 个 ONNX 节点中，347 个 `Conv`、276 个 `Concat`、93 个 `Add` 与 23 个 `Mul` 完成 INT8 QDQ 覆盖；(b) Quark XINT8 将模型由 $66.6\text{ MB}$ 压降至 $17.9\text{ MB}$（$3.72\times$），离线编译产物持久化总计 $40.5\text{ MB}$。_

定量数据揭示了三项关键机制结论：

1. **量化完整性直接决定 XDNA1 图分区成败**：在未量化状态下，尽管 ORT 报告 `VitisAIExecutionProvider` 就绪，图编译耗费近 `100 s` 却未产出任何 `.xmodel` 磁盘缓存且 `xrt-smi` 上下文为零；经 Quark XINT8 对全部 347 层 `Conv`、276 层 `Concat`、93 层 `Add` 及 23 层 `Mul` 完成对称二次幂量化（全流程耗时 `82.0 s`，其中校准 `9.9 s`）后，编译器成功生成 `33.5 MB` `compiled.*.xmodel`（附带 `2.85 MB` `context.json` 与 `4.15 MB` `4x4.xclbin`），主干单 Tile 延迟骤降 **`12.5×–12.6×`**。
2. **NPU 整型吞吐已超越同平台核显 FP32 基线**：独立 15 轮基准下 NPU XINT8 主干均值为 `116.9 ms/tile`，在完整 40-Tile 超分异构管线协同执行中主干均值为 `118.4 ms/tile`，较 780M DirectML FP32 主干（`154.7 ms/tile`）提速 **`1.31×`**；叠加 DirectML 侧 `29.5 ms/tile` 上采样后，完整端到端单 Tile 耗时稳定在 `150.0 ms/tile`，在释放核显算力的同时实现了显著的异构加速。
3. **持久化强指纹缓存是桌面交互可用性的必要条件**：首次针对 `4x4.xclbin` 编译 23-RRDB 深层网络耗时 `334.03 s`，但启用磁盘缓存后正式会话加载仅需 `3.59–3.64 s`（子进程硬件探测 `3.65–3.83 s`），将初始化开销降低 **`92×`**。

### 4.4 稳态硬件利用率与低开销遥测观测

为避免传统高频 PowerShell / WMI 子进程轮询干扰推理流水线，系统通过 `dxcore.dll` 识别适配器硬件类型（精准区分 `GPU` 与 `NPU` LUID），并在后台守护线程中调用原生 `pdh.dll` 英文计数器（`PdhAddEnglishCounterW`）异步采集 `\GPU Engine(*)\Utilization Percentage`，主线程以 $O(1)$ 锁读获取最新快照。如图 9 所示：

- **真实异构并发负载**：在连续 40-Tile 超分稳态运行期间，遥测稳定捕获 **`80.7%–100.0%` 的进程级 NPU 占用**与 **`15.5%–24.6%` 的 iGPU 占用**；同步 `xrt-smi` 显示 AIE 分区保持 `Active`（`Columns: [1, 2, 3, 4]`，`562 MB` 内存，`544 GOPS`，`0 Err`），与 Windows 任务管理器中的硬件负载波形及共享内存曲线完全吻合。
- **微秒级观测开销**：后台异步采样使主线程 `sample()` 接口峰值耗时仅 **`24.4 μs`**（$< 30\ \mu\text{s}$），相对 `150.0 ms/tile` 的推理周期开销占比低于 `0.02%`。

![图 9：稳态异构硬件利用率与 APU 共享内存占用对比](/assets/img/posts/video4x/fig3_npu_hardware_telemetry.svg)
_图 9：稳态运行下的异构硬件负载与内存观测。(a) 修复后 Real-ESRGAN 协同管线稳定驱动 $80.7\%\text{–}100.0\%$ 进程级 NPU 与 $15.5\%\text{–}24.6\%$ 核显负载；(b) `93.2 MB`（$0.65\%$）与 `562 MB`（$3.95\%$）的共享内存对比解释了小模型在任务管理器中内存曲线近乎平坦的现象。_

---

## 5. 讨论、局限与结论（Discussion, Limitations, and Conclusion）

### 5.1 工程启示

本报告在消费级 AMD Ryzen 7 8845H 平台上的系统实践提炼出四项可复用的异构部署范式：

1. **按微架构亲和性与数值敏感度划分协同边界**：将高算术强度规则卷积主干（RRDB）以静态形状 + XINT8 卸载至 XDNA1 NPU，同时将坐标敏感的双向光流重采样与空间上采样保留于 DirectML iGPU，是在消费级 APU 上同时兼顾吞吐与精度的有效路径。
2. **以驱动层硬件提交增量替代框架级 EP 判据**：在编译型 NPU 运行时中，仅检查 ORT Provider 列表不足以排除静默 CPU 回退；将子进程隔离探测、`disable_fallback()` 与 `xrt-smi` 提交/完成增量共同纳入 Fail-Closed 准入契约，是避免假阳性加速的根本保障。
3. **强指纹持久化缓存与产物溯源缺一不可**：深层 CNN 的离线 NPU 编译耗时达分钟级，唯有将模型本体、外部权重、编译参数、硬件家族与驱动版本统一纳入缓存指纹，并校验量化主干与浮点上采样的版本一致性，才能兼顾冷启动效率与跨版本安全性。
4. **统一内存平台需协同治理工作集与遥测开销**：逐帧流式编解码将超分内存上限压制在单帧级别，原生 DXCore + PDH 后台采样则以微秒级代价提供了可验证的进程级 GPU/NPU 归因观测。

### 5.2 当前局限与后续方向

为保持实证严谨性，当前实验原型仍存在四项明确边界：第一，XDNA1 依赖固定输入形状，非标准分辨率视频在 RIFE 管线中未命中预设档位时会自动回退至动态图并跳过 NPU；第二，受限 `MinMSE` 校准在 23-RRDB 网络上的高内存开销，当前默认采用 `NonOverflow` 校准策略，未来可结合分块激活统计或实拍视频帧校准集进一步提升量化画质；第三，本次 `PSNR = 29.45 dB` 测量基于单张 $256\times 256$ 合成纹理图对比 DirectML FP32 基线，尚未覆盖 REDS / Vid4 等大规模自然与动漫视频测试集的时序一致性评估；第四，受 DirectML 与 VitisAI 并发 `run_with_iobinding` 的线程安全约束，`IOBinding` 零拷贝与跨帧对 `dual-stream` 重叠目前处于互斥执行状态，后续将随新一代驱动与 XDNA2（Strix / Krackan）运行时演进继续探索帧级异步流水并发。

---

## 参考文献（References）

1. Huaizu Jiang, Deqing Sun, Varun Jampani, Ming-Hsuan Yang, Erik Learned-Miller, Jan Kautz. *Super SloMo: High Quality Estimation of Multiple Intermediate Frames for Video Interpolation*. CVPR 2018. [Paper Link](https://openaccess.thecvf.com/content_cvpr_2018/html/Jiang_Super_SloMo_High_CVPR_2018_paper.html)
2. Wenbo Bao, Wei-Sheng Lai, Chao Ma, Xiaoyun Zhang, Zhiyong Gao, Ming-Hsuan Yang. *Depth-Aware Video Frame Interpolation*. CVPR 2019. [Paper Link](https://openaccess.thecvf.com/content_CVPR_2019/html/Bao_Depth-Aware_Video_Frame_Interpolation_CVPR_2019_paper.html)
3. Simon Niklaus, Feng Liu. *Softmax Splatting for Video Frame Interpolation*. CVPR 2020. [Paper Link](https://openaccess.thecvf.com/content_CVPR_2020/html/Niklaus_Softmax_Splatting_for_Video_Frame_Interpolation_CVPR_2020_paper.html)
4. Zhewei Huang, Tianyuan Zhang, Wen Heng, Boxin Shi, Shuchang Zhou. *Real-Time Intermediate Flow Estimation for Video Frame Interpolation*. ECCV 2022. [DOI Link](https://doi.org/10.1007/978-3-031-19781-9_36) · [arXiv:2011.06294](https://arxiv.org/abs/2011.06294)
5. Fitsum Reda, Janne Kontkanen, Eric Tabellion, Deqing Sun, Caroline Pantofaru, Brian Curless. *FILM: Frame Interpolation for Large Motion*. ECCV 2022. [arXiv:2202.04901](https://arxiv.org/abs/2202.04901) · [Project Page](https://film-net.github.io/)
6. Chao Dong, Chen Change Loy, Kaiming He, Xiaoou Tang. *Learning a Deep Convolutional Network for Image Super-Resolution*. ECCV 2014. [Project Page](https://mmlab.ie.cuhk.edu.hk/projects/SRCNN.html)
7. Xintao Wang, Ke Yu, Shixiang Wu, Jinjin Gu, Yihao Liu, Chao Dong, Yu Qiao, Chen Change Loy. *ESRGAN: Enhanced Super-Resolution Generative Adversarial Networks*. ECCVW 2018. [PDF Link](https://openaccess.thecvf.com/content_ECCVW_2018/papers/11133/Wang_ESRGAN_Enhanced_Super-Resolution_Generative_Adversarial_Networks_ECCVW_2018_paper.pdf)
8. Xintao Wang, Liangbin Xie, Chao Dong, Ying Shan. *Real-ESRGAN: Training Real-World Blind Super-Resolution with Pure Synthetic Data*. ICCVW 2021. [CVF Link](https://openaccess.thecvf.com/content/ICCV2021W/RealAI/html/Wang_Real-ESRGAN_Training_Real-World_Blind_Super-Resolution_With_Pure_Synthetic_Data_ICCVW_2021_paper.html) · [DOI:10.1109/ICCVW54120.2021.00217](https://doi.org/10.1109/ICCVW54120.2021.00217)
9. Alejandro Rico et al. *AMD XDNA NPU in Ryzen AI Processors*. IEEE Micro, 44(6):73–82, 2024. [DOI Link](https://doi.org/10.1109/mm.2024.3423692)
10. AMD. *AMD XDNA Architecture*. [Official Page](https://www.amd.com/en/technologies/xdna.html)
11. AMD. *AMD CDNA Architecture*. [Official Page](https://www.amd.com/en/technologies/cdna.html)
12. AMD. *ROCm Open Software Stack*. [Official Page](https://www.amd.com/en/products/software/rocm.html)
