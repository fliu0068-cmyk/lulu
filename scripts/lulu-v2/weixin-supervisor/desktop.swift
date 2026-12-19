import Cocoa
import ApplicationServices

typealias Row = [String:String]
let args = CommandLine.arguments
guard args.count == 2, UUID(uuidString:args[1]) != nil else {exit(1)}
let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Lulu-UI/"+args[1])
func finish(_ value:[String:Any]) -> Never {
    try? JSONSerialization.data(withJSONObject:value).write(to:dir.appendingPathComponent("reply"),options:.atomic)
    exit(0)
}
guard let data = try? Data(contentsOf:dir.appendingPathComponent("request")),
      let job = try? JSONDecoder().decode(Row.self,from:data) else {exit(1)}
guard AXIsProcessTrusted() else {
    if job["probe"] == "yes" {
        let options = ["AXTrustedCheckOptionPrompt":true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(options)
    }
    finish(["error":"需要在 Mac 辅助功能中允许 Lulu UI"])
}
if job["probe"] != nil { finish(["trusted":true]) }
guard let bid = job["id"], let path = job["path"],
      ["/Applications","/System/Applications","/System/Applications/Utilities"].contains((path as NSString).deletingLastPathComponent)
else {finish(["trusted":true])}
let apps = NSRunningApplication.runningApplications(withBundleIdentifier:bid).filter{$0.bundleURL?.path == path && $0.activationPolicy == .regular}
guard apps.count == 1 else {finish(["error":"没有唯一运行中的应用，请先打开"])}
let app = apps[0]
let pid = app.processIdentifier
let root = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(root,1)
func get(_ el:AXUIElement,_ key:String)->CFTypeRef? {
    var v:CFTypeRef?
    AXUIElementCopyAttributeValue(el,key as CFString,&v)
    return v
}
func window()->AXUIElement? {
    guard let v = get(root,"AXFocusedWindow"), CFGetTypeID(v)==AXUIElementGetTypeID() else{return nil}
    return (v as! AXUIElement)
}
_ = AXUIElementSetAttributeValue(root,"AXManualAccessibility" as CFString,kCFBooleanTrue)
Thread.sleep(forTimeInterval:0.25)
guard let win = window() else {finish(["error":"没有可读的应用窗口"])}
var rows=[Row](), controls=[String:AXUIElement](), count=0
let roles=["AXButton","AXPopUpButton","AXMenuItem","AXTab","AXDisclosureTriangle"]
func scan(_ el:AXUIElement,_ key:String,_ depth:Int){
    guard depth<38, count<3500 else{return}
    count+=1
    var p:pid_t=0
    guard AXUIElementGetPid(el,&p) == .success,p==pid,let role=get(el,"AXRole") as? String else{return}
    if ["AXTextArea","AXTextField","AXComboBox","AXSecureTextField","AXPasswordField"].contains(role){return}
    let action=roles.contains(role)
    if action || ["AXStaticText","AXHeading","AXProgressIndicator"].contains(role){
        let attrs=action ? ["AXTitle","AXDescription","AXHelp"]:["AXValue","AXDescription"]
        for attr in attrs {
            guard let t=get(el,attr) as? String,!t.isEmpty else{continue}
            let nav = #"(?i)^(?:打开|显示|查看|展开|open |show )?(?:设置|偏好设置|个人资料|用户|账号|帐户|账户|我的|个人中心|用量|使用量|额度|使用限额|余额|明细|统计|详情|概览|关于|状态|帮助|更多|菜单|侧边栏|通用|信息|历史记录|返回|下一页|上一页|刷新|settings|preferences|profile|user|account|usage|limits|balance|details|overview|about|status|help|more|menu|sidebar|general|info|back|next|previous|refresh)(?:与余额|菜单|面板|详情|设置| menu| limits| details|…|\.\.\.)?$"#
            let metric = #"(?i)^(?:剩余|已用|重置|可用|余额|充值余额|额度|用量|限额|小时|天|周|月|年|日|分钟|更多|计费|免费|套餐|订阅|每|使用|限制|总计|截至|于|后|内|下次|今天|明天|本周|weekly|daily|remaining|left|used|reset|hours?|days?|weeks?|minutes?|[hdm]|USD|CNY|GB|MB|KB|版本|version|状态|进度|运行中|已连接|未连接|在线|离线|[\d.,%:：¥￥$€ /·|()（）+-])+$"#
            let allowed=t.range(of:nav,options:.regularExpression) != nil
            if t.count<=48 && (allowed || (t.range(of:metric,options:.regularExpression) != nil && t.range(of:#"\d{5}|^\d+$"#,options:.regularExpression)==nil)) {
                rows.append(["role":role,"label":t,"key":key,"navigation":allowed && action ? "yes":"no"])
                if action && allowed {controls[key]=el}
            }
            break
        }
    }
    if let children=get(el,"AXChildren") as? [AXUIElement]{
        for (i,ch) in children.prefix(600).enumerated(){scan(ch,key+"."+String(i),depth+1)}
    }
}
scan(win,"w",0)
if let key=job["key"] {
    guard String(pid)==job["pid"],let el=controls[key],let r=rows.first(where:{$0["key"]==key}),
          r["role"]==job["role"],r["label"]==job["label"],window()==win,
          (get(el,"AXEnabled") as? Bool) != false, let expiry=Double(job["expiry"] ?? ""), Date().timeIntervalSince1970 < expiry
    else {finish(["error":"控件已变化，请重新观察"])}
    guard AXUIElementPerformAction(el,"AXPress" as CFString) == .success else{finish(["error":"控件未响应"])}
    Thread.sleep(forTimeInterval:0.55)
    guard let current=window() else {finish(["error":"已尝试操作，未能复查"])}
    rows=[];controls=[:];count=0;scan(current,"w",0)
}
finish(["pid":String(pid),"rows":rows])
