<p align="center"><img src="docs/cover.png" width="100%" alt="雨课堂课件批量导出。每份课件一个 PDF，一次下载一个 ZIP。"></p>

# 雨课堂课件批量导出

在雨课堂的「未完成」列表勾选课件，点一次 **导出 ZIP**。扩展使用雨课堂打印版式生成独立 PDF，按课件名称保存，再合成一个压缩包。

[**下载插件 ZIP（v2.1.0）**](https://github.com/PengyuLaider/yuketang-courseware-exporter/releases/download/v2.1.0/yuketang-courseware-exporter-2.1.0.zip) · [版本记录](https://github.com/PengyuLaider/yuketang-courseware-exporter/releases) · [使用说明](使用说明.md)

## 安装与使用

1. 下载上方安装包，解压至一个固定文件夹。
2. 在 Chromium 118 或更高版本的浏览器进入扩展管理页。Chrome 和 360 极速浏览器 X 可在地址栏输入 `chrome://extensions/`，Edge 使用 `edge://extensions/`。
3. 开启 **开发者模式**，点击 **加载已解压的扩展程序**，选择含 `manifest.json` 的文件夹。
4. 登录雨课堂，打开一门课程的 **未完成** 列表，点击扩展图标。勾选课件并点击 **导出 ZIP**。下载目录下的 **雨课堂课件** 文件夹会收到压缩包。

已有旧版时，将新版解压到原安装文件夹，然后在扩展管理页点 **重新加载**。

## 界面预览

下图是插件在 Chromium 中打开虚构示例课程时的实际界面。

![导出界面，左侧可勾选课件，右侧显示所选份数、总页数与导出状态](docs/dashboard.png)

<details><summary>查看窄屏布局</summary>
<p><img src="docs/mobile.png" width="310" alt="窄屏布局将本次导出和状态放在课件清单上方"></p>
</details>

## 导出过程中

| 在界面中看到 | 扩展正在做什么 |
| --- | --- |
| 已就绪 12/18 页，图片 24/30 | 逐页等待正文图片解码。部分页面提前就绪时，其他页面可以继续加载。 |
| 重新读取课件并恢复缺页 | 短暂断线会触发重试。持续缺图时，扩展重新取得当前课件，并尝试雨课堂提供的同页完整预览。 |
| 第 3 页使用整页预览 | 该页以图片呈现，清晰度取决于预览图，页内文字可能无法选取。具体页码会写入 ZIP 内的导出说明。 |
| 某份课件失败 | 其余课件继续，已生成的文件照常打包。点击 **重试未导出的课件** 可单独重试剩余项。 |

导出页和原课程页需要保留到打包结束，可切换到其他标签页。停止任务会保留本轮已生成的 PDF。下载中断时，可在导出页点击 **再次保存 ZIP**。

## 权限和数据

扩展通过当前登录的雨课堂会话读取课件，并检查每份课件的查看和打印权限。预览、PDF 和 ZIP 都在浏览器内处理。

| 权限 | 用途 |
| --- | --- |
| `https://*.yuketang.cn/*`、`scripting` | 读取课程列表、核验权限、检查该课件的打印页面 |
| `debugger` | 在本批次的雨课堂打印标签页调用 Chromium 打印接口生成 PDF |
| `downloads` | 把打包后的 ZIP 保存到本机下载目录 |

## 开发与验证

下载源码后可直接加载仓库根目录。运行 `node --test tests/core.test.mjs` 检查逐页加载、权限与打包逻辑。运行 `python scripts/package.py` 可在 `dist/` 生成相同结构的安装包。浏览器回归用例使用虚构课程，覆盖加载缓慢、资源失败及多份 PDF 接续导出。
