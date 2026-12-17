import Cocoa
import ApplicationServices
import CryptoKit

umask(0o077)
let argv = CommandLine.arguments
guard argv.count == 2, UUID(uuidString: argv[1]) != nil else { exit(1) }
let fm = FileManager.default
let dir = fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Lulu-Computer/"+argv[1])
let request = dir.appendingPathComponent("request")
func valid(_ url: URL, _ mode: Int, _ type: FileAttributeType) -> Bool {
    guard url.resolvingSymlinksInPath().path == url.path,
          let attrs = try? fm.attributesOfItem(atPath: url.path),
          attrs[.type] as? FileAttributeType == type,
          attrs[.ownerAccountID] as? UInt32 == getuid(),
          attrs[.posixPermissions] as? Int == mode else {return false}
    return true
}
guard valid(dir,0o700,.typeDirectory),valid(request,0o600,.typeRegular),
      let data = try? Data(contentsOf:request), data.count < 65536,
      let job = try? JSONDecoder().decode([String:String].self,from:data) else {exit(1)}
func finish(_ result: [String:Any]) -> Never {
    try? JSONSerialization.data(withJSONObject:result).write(to:dir.appendingPathComponent("reply"),options:.atomic)
    exit(0)
}
func fail(_ message:String) -> Never { finish(["error":message]) }
guard AXIsProcessTrusted() else {
    if job["probe"] == "yes" {
        _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt":true] as CFDictionary)
    }
    fail("需要在 Mac 辅助功能中允许 Lulu Computer")
}
if job["probe"] != nil { finish(["trusted":true]) }
guard let bid=job["id"],let path=job["path"],
      ["/Applications","/System/Applications","/System/Applications/Utilities", NSHomeDirectory()+"/Applications"].contains((path as NSString).deletingLastPathComponent),
      URL(fileURLWithPath:path).resolvingSymlinksInPath().path == path else {fail("应用路径不符")}
func target() -> NSRunningApplication? {
    let candidates=NSRunningApplication.runningApplications(withBundleIdentifier:bid).filter{
        $0.bundleURL?.path == path && !$0.isTerminated && $0.activationPolicy == .regular
    }
    return candidates.count == 1 ? candidates.first : nil
}
guard let app=target() else {fail("没有唯一运行中的目标应用")}
let pid=app.processIdentifier
let root=AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(root,0.6)
func get(_ el:AXUIElement,_ attr:String)->CFTypeRef? {
    var v:CFTypeRef?
    AXUIElementCopyAttributeValue(el,attr as CFString,&v)
    return v
}
func element(_ el:AXUIElement,_ attr:String)->AXUIElement? {
    guard let v=get(el,attr), CFGetTypeID(v)==AXUIElementGetTypeID() else{return nil}
    return (v as! AXUIElement)
}
func owned(_ el:AXUIElement)->Bool {
    var p:pid_t=0
    return AXUIElementGetPid(el,&p) == .success && p==pid
}
func writable(_ el:AXUIElement,_ attr:String)->Bool{
    var b:DarwinBoolean=false
    return AXUIElementIsAttributeSettable(el,attr as CFString,&b) == .success && b.boolValue
}
func string(_ e:AXUIElement,_ key:String)->String { get(e,key) as? String ?? "" }
func hash(_ parts:[String])->String {
    let bytes = try! JSONEncoder().encode(parts)
    return Data(SHA256.hash(data:bytes)).base64EncodedString()
}
func geometry(_ e:AXUIElement)->String {
    var p=CGPoint.zero, s=CGSize.zero
    if let a=get(e,"AXPosition"), CFGetTypeID(a)==AXValueGetTypeID(){ _=AXValueGetValue(a as! AXValue,.cgPoint,&p) }
    if let a=get(e,"AXSize"), CFGetTypeID(a)==AXValueGetTypeID(){ _=AXValueGetValue(a as! AXValue,.cgSize,&s) }
    return "\(p) \(s)"
}
func windowID(_ w:AXUIElement)->String{
    hash([bid,path,String(pid),String(describing:app.launchDate),string(w,"AXIdentifier"),string(w,"AXTitle"),geometry(w),string(w,"AXDocument")])
}
func protected(_ e:AXUIElement)->Bool{
    let kind=string(e,"AXRole")+" "+string(e,"AXSubrole")
    return kind.contains("Secure") || kind.contains("Password") || (get(e,"AXProtectedContent") as? Bool)==true
}
struct Control {
    let element:AXUIElement, key:String, role:String, label:String, actions:[String], position:String
    var row:[String:Any]{["key":key,"role":role,"label":label,"actions":actions]}
}
func control(_ el:AXUIElement,_ position:String,_ identity:String)->Control? {
    guard owned(el), !protected(el), (get(el,"AXHidden") as? Bool) != true else{return nil}
    let role=string(el,"AXRole")
    let input=["AXTextField","AXSearchField","AXTextArea","AXComboBox"].contains(role)
    let raw=get(el,"AXValue")
    let value=(raw as? String) ?? (raw as? NSNumber)?.stringValue ?? ""
    var label=string(el,"AXTitle")
    if label.isEmpty {label=string(el,"AXDescription")}
    if label.isEmpty {label=string(el,"AXPlaceholderValue")}
    // Accessible names and visible values are independent. Never expose editable field contents.
    if !input && ["AXStaticText","AXHeading","AXProgressIndicator","AXValueIndicator","AXLevelIndicator","AXSlider","AXCheckBox","AXRadioButton"].contains(role) {
        let display=value.isEmpty ? string(el,"AXValueDescription") : value
        if !display.isEmpty && display != label {
            label = label.isEmpty ? display : String(label.prefix(60))+" · "+display
        }
    } else if label.isEmpty && role=="AXLink" { label=value }
    var ops=[String]()
    if (get(el,"AXEnabled") as? Bool) != false {
        var names:CFArray?
        AXUIElementCopyActionNames(el,&names)
        let supported=names as? [String] ?? []
        if supported.contains("AXPress"){ops.append("press")}
        if input {
            if writable(el,"AXFocused"){ops.append("focus")}
            if let v=get(el,"AXValue") as? String,v.isEmpty,writable(el,"AXValue"){ops.append("fill")}
        }
        if let bar=element(el,"AXVerticalScrollBar"),owned(bar),writable(bar,"AXValue"),get(bar,"AXValue") is NSNumber{
            ops+=["scrollUp","scrollDown"]
        }
    }
    let key=hash([identity,position,role,string(el,"AXSubrole"),string(el,"AXIdentifier"),geometry(el),label,value,ops.joined()])
    return Control(element:el,key:key,role:role,label:String(label.prefix(180)),actions:ops,position:position)
}
let deadline=ProcessInfo.processInfo.systemUptime+9
func scan(_ window:AXUIElement)->[Control]{
    let id=windowID(window)
    var rows=[Control](),count=0
    func walk(_ e:AXUIElement,_ pos:String,_ depth:Int){
        guard depth<42, count<1800,rows.count<350,ProcessInfo.processInfo.systemUptime<deadline else{return}
        count+=1
        guard let node=control(e,pos,id) else{return}
        if depth==0 || !node.actions.isEmpty || !node.label.isEmpty {rows.append(node)}
        if ["AXTextField","AXSearchField","AXTextArea","AXComboBox"].contains(node.role){return}
        if let children=get(e,"AXChildren") as? [AXUIElement]{
            for (i,c) in children.prefix(500).enumerated(){walk(c,pos+"."+String(i),depth+1)}
        }
    }
    walk(window,"w",0)
    return rows
}
_ = AXUIElementSetAttributeValue(root,"AXManualAccessibility" as CFString,kCFBooleanTrue)
Thread.sleep(forTimeInterval:0.2)
guard let win=element(root,"AXFocusedWindow"),owned(win) else{fail("没有可读的目标窗口")}
let before=scan(win)
var reply:[String:Any]=["pid":String(pid),"rows":before.map{$0.row}]
guard let action=job["action"] else{finish(reply)}
guard String(pid)==job["pid"],let key=job["key"],let node=before.first(where:{$0.key==key}),
      node.actions.contains(action),target()==app,element(root,"AXFocusedWindow")==win,
      control(node.element,node.position,windowID(win))?.key==key,
      let expiry=Double(job["expiry"] ?? ""),expiry>Date().timeIntervalSince1970,
      expiry<Date().timeIntervalSince1970+300,valid(request,0o600,.typeRegular)
else{finish(["error":"目标或控件已变化，请重新观察","performed":false])}
let el=node.element
var result:AXError
var bar:AXUIElement?, initial=0.0
switch action {
case "press":result=AXUIElementPerformAction(el,"AXPress" as CFString)
case "focus":result=AXUIElementSetAttributeValue(el,"AXFocused" as CFString,kCFBooleanTrue)
case "fill":
    guard let t=job["text"],!t.isEmpty,t.utf8.count<=16384, !t.contains("\0"),get(el,"AXValue") as? String == "" else{fail("仅允许填写空白普通文本框")}
    result=AXUIElementSetAttributeValue(el,"AXValue" as CFString,t as CFString)
case "scrollUp","scrollDown":
    guard let b=element(el,"AXVerticalScrollBar"),owned(b),let number=get(b,"AXValue") as? NSNumber else{fail("滚动条已改变")}
    initial=number.doubleValue;bar=b
    let next=max(0,min(1,initial+(action=="scrollDown" ? 0.25 : -0.25)))
    guard next != initial else {fail("已到滚动边界")}
    result=AXUIElementSetAttributeValue(b,"AXValue" as CFString,NSNumber(value:next))
default:fail("未知动作")
}
guard result == .success else{fail("操作结果不确定，请观察后判断，勿盲目重试")}
Thread.sleep(forTimeInterval:0.4)
guard target()==app,let current=element(root,"AXFocusedWindow"),owned(current) else{
    finish(["performed":true,"verified":false,"pid":String(pid),"rows":[]])
}
var after=scan(current)
if action=="press" {
    let baseline=before.map { $0.role+"|"+$0.label }
    for delay in [0.35,0.65,1.0] {
        guard after.map({ $0.role+"|"+$0.label })==baseline, ProcessInfo.processInfo.systemUptime+delay<deadline else {break}
        Thread.sleep(forTimeInterval:delay)
        guard target()==app,let latest=element(root,"AXFocusedWindow"),owned(latest) else {after=[];break}
        after=scan(latest)
    }
}
var verified=false
if action=="fill"{verified=get(el,"AXValue") as? String == job["text"]}
if action=="focus"{verified=(get(el,"AXFocused") as? Bool)==true}
if let b=bar,let v=get(b,"AXValue") as? NSNumber{verified=v.doubleValue != initial}
finish(["performed":true,"verified":verified,"pid":String(pid),"rows":after.map{$0.row}])
