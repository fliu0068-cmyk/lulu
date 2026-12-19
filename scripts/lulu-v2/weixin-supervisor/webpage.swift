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
    finish(["error":"需要在 Mac 辅助功能中允许 Lulu Web"])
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
    let windows=get(root,"AXWindows") as? [AXUIElement] ?? []
    let standard=windows.filter{(get($0,"AXSubrole") as? String)=="AXStandardWindow"}
    if standard.count==1{return standard[0]}
    for key in ["AXMainWindow","AXFocusedWindow"]{
        if let v=get(root,key), CFGetTypeID(v)==AXUIElementGetTypeID(){return (v as! AXUIElement)}
    }
    return windows.count==1 ? windows[0]:nil
}
_ = AXUIElementSetAttributeValue(root,"AXManualAccessibility" as CFString,kCFBooleanTrue)
Thread.sleep(forTimeInterval:0.25)
guard let host=job["host"],!host.isEmpty else {finish(["error":"缺少网站"])}
func urlOf(_ el:AXUIElement)->URL? {
    for k in ["AXURL","AXDocument"] {
        if let u=get(el,k) as? URL {return u}
        if let s=get(el,k) as? String,let u=URL(string:s){return u}
    }
    return nil
}
func matches(_ u:URL?)->Bool {
    guard let u=u else{return false}
    if host=="localhost" {return u.scheme=="http" && u.host==host}
    return u.scheme=="https" && u.host==host && (u.port==nil || u.port==443) && u.user==nil && u.password==nil
}
func children(_ el:AXUIElement)->[AXUIElement] {get(el,"AXChildren") as? [AXUIElement] ?? []}
var count=0
func find(_ el:AXUIElement,_ depth:Int)->AXUIElement? {
    guard depth<30,count<1500 else{return nil}
    count+=1
    if get(el,"AXRole") as? String=="AXWebArea" {return matches(urlOf(el)) ? el:nil}
    for child in children(el){if let w=find(child,depth+1){return w}}
    return nil
}
var page:AXUIElement?
for _ in 0..<3 {
    count=0
    if let w=window(),let area=find(w,0){page=area;break}
    Thread.sleep(forTimeInterval:0.35)
}
guard let area=page,let source=urlOf(area) else {finish(["error":"未找到目标域名的当前网页。可能未打开、仍在载入、网页地址不符或浏览器没有提供网页结构。"])}
var rows=[Row]()
var targets=[String:AXUIElement]()
count=0
func scan(_ el:AXUIElement,_ depth:Int,_ key:String){
    guard depth<60,count<4500,rows.count<900 else{return}
    count+=1
    guard let role=get(el,"AXRole") as? String else{return}
    if ["AXTextField","AXTextArea","AXComboBox","AXSecureTextField","AXPasswordField","AXWebArea","AXMenuListPopup"].contains(role){return}
    let link=role=="AXLink"
    if link || ["AXStaticText","AXHeading","AXProgressIndicator","AXButton","AXTab","AXImage"].contains(role){
        for attr in ["AXTitle","AXDescription","AXValue"]{
            guard let t=get(el,attr) as? String,!t.isEmpty else{continue}
            if t.count<=80 && t.range(of:#"(?i)@|https?:|密[码钥]|验证码|令牌|密码|secret|token|password|cookie|[a-z0-9_-]{25}|\d{6}"#,options:.regularExpression)==nil {
                var r=["role":role,"label":t,"key":key]
                if link, let dest=urlOf(el),matches(dest),dest.query==nil,dest.fragment==nil,dest.path.count<=120,
                dest.path.range(of:#"(?i)logout|delete|remove|signout|unsubscribe|checkout|auth|reset|submit|confirm|buy|pay|redeem"#,options:.regularExpression)==nil {
                    r["destination"]=dest.absoluteString
                    targets[key]=el
                }
                rows.append(r)
            }
            break
        }
    }
    for (i,ch) in children(el).prefix(800).enumerated(){scan(ch,depth+1,key+"."+String(i))}
}
for (i,ch) in children(area).enumerated(){scan(ch,0,"w."+String(i))}
guard urlOf(area)==source else{finish(["error":"网页已变化，请重新观察"])}
if let key=job["key"]{
    guard let target=targets[key],job["pid"]==String(pid),job["source"]==source.absoluteString,
          let row=rows.first(where:{$0["key"]==key}),row["label"]==job["label"],row["destination"]==job["destination"],
          let dest=urlOf(target),dest.absoluteString==job["destination"],matches(dest),
          let expiry=Double(job["expiry"] ?? ""),Date().timeIntervalSince1970<expiry,
          AXUIElementPerformAction(target,"AXPress" as CFString) == .success else {finish(["error":"链接变化或无法点击，请重新观察"])}
    finish(["pressed":true])
}
finish(["rows":rows,"pid":String(pid),"source":source.absoluteString])
