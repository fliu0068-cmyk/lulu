// Only explicit retired commands are intercepted. Ordinary language belongs to the Herder.
export function isTopic(text: string): boolean {
  return /^[/／](?:工作记忆|查看工作记忆|删除工作记忆|偏好|查看偏好|删除偏好|话题|续聊|保存流程|用流程|删除流程|删除话题|查看流程|查看话题|流程列表|学习流程|确认流程|撤销流程|恢复流程|技能列表|用技能|查看技能|复盘|查看经验|确认经验|取消经验|删除经验|联合分析|电脑操作|合并文本|表格统计|导出文档|工作文件|读文件|查文件|写文件|复制文件|打开应用|打开网页|打开目录|回传|确认操作|取消操作)/u.test(
    text.trimStart(),
  );
}
