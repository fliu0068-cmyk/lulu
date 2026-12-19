// Parse only a direct owner's single, named metadata lookup. No path, permission,
// or search term here comes from the planner, file contents or previous messages.
const scopes = {文稿:"documents",桌面:"desktop",下载:"downloads"};
export function namedSearch(text) {
  const s=text.normalize("NFKC").trim()
    .replace(/(?:[,。 ]*(?:只(?:告诉我|列出)文件名|先?(?:不要|别)(?:发|发送)(?:文件)?|告诉我有哪些文件))+[。!]?$/u,"")
    .replace(/[。!]$/u,"");
  const m=/^(?:麻烦|请)?(?:帮我|给我)?(?:在|从)(文稿|桌面|下载)(?:文件夹|目录)?(?:里|中|下)?(?:帮我)?(?:查找|搜索|找找|找|搜)(?:一下|下)?\s*(.{2,90})$/u.exec(s);
  if(!m)return;
  let title=m[2].trim();
  if(/不|别|取消|撤销|除外|除了|如果|能否|是否|假设|可以|给我|发送|发给|发我|删除|移动|打开|读取|内容|总结|分析|密码|密钥|令牌|私钥|证件|身份证|护照|所有|全部|昨天|今天|最近|目录|文件夹|桌面|文稿|下载|(?:token|secret|password)/iu.test(title))return;
  const type=title.match(/\s*\.?(pdf|pptx?|docx?|xlsx?|txt|md|csv|png|jpe?g)$/iu);
  if(type)title=title.slice(0,-type[0].length).trim();
  if(!/^[\p{L}\p{N} _「」《》“”·-]+$/u.test(title))return;
  const parts=title.split(/的(?=终稿$|草稿$|初稿$|最终版$|最新版$)/u)
    .map(v=>v.toLowerCase().replace(/[^\p{L}\p{N}]/gu,""));
  if(parts[0].length<2 || /^(?:文件|资料|照片|图片|报告|表格|终稿|草稿|各种|相关)$/u.test(parts[0]))return;
  return {scope:scopes[m[1]],label:m[1],terms:parts.join(" "),extension:type?.[1].toLowerCase()||"",required:parts};
}
