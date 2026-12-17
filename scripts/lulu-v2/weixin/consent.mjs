// Interpret only whole replies to the current offer. A question, exception,
// or change of scope must never be interpreted as unconditional consent.
export function decision(raw, action = "task") {
	const line = raw
		.trim()
		.replace(/[。！!]+$/u, "")
		.replace(/[，,\s]+/gu, "");
	if (
		/^(?:不行|不要|不同意|不允许|拒绝|拒绝这一步|取消|算了|不用了|不必了|先算了|还是算了|先不(?:做|改|发|执行|用了)|先别(?:做|改|发|执行)|别(?:做|改|发|执行)了)(?:吧|了)?$/u.test(
			line,
		)
	)
		return "no";
	const text = line.replace(
		/^(?:没问题|嗯嗯|嗯|好啊|好的|可以|行)(?=那|就|你|直接|按|去|开始|继续|没问题|发|改|做|执行)/u,
		"",
	);
	if (
		/^(?:好|好的|好啊|好呀|好吧|好嘞|行|行啊|行吧|可以|可以的|可以啊|可以呀|当然可以|没问题|没问题的|对|对的|是的|是|同意|我同意|允许|确认|没错|就这样|就这么办|就这么做|按你说的|就按你说的|按这个来|就按这个来|就按这个方案|照你说的办|OK|ok|👍)$/u.test(
			line,
		)
	)
		return "yes";
	if (
		/^(?:那)?(?:就)?(?:你)?(?:直接)?(?:按你说的|按这个方案|照你说的|照这个|按这个|按原计划|这么|这样)(?:办|来|做|处理|执行)(?:吧|就行)?$/u.test(
			text,
		)
	)
		return "yes";
	if (
		/^(?:那)?(?:你)?(?:就|直接|现在|赶紧|可以)?(?:开始|继续|执行|去做|做|处理|开始做|继续做|继续执行|帮我弄|动手)(?:吧|就行|好了|了)?$/u.test(
			text,
		)
	)
		return "yes";
	if (
		action === "send" &&
		/^(?:那)?(?:你)?(?:就|直接|现在|可以)?(?:发给我|发我|发过来|发|发送|传给我|发到我微信上)(?:吧|就行|好了)?$/u.test(
			text,
		)
	)
		return "yes";
	if (
		action === "edit" &&
		/^(?:那)?(?:就|直接|按这个|照这样|就这么)?(?:改|修改|改好发我)(?:吧|就行)?$/u.test(
			text,
		)
	)
		return "yes";
	if (
		action === "goal" &&
		/^(?:就)?(?:记下来|记上|记住|加上|这样安排|这么安排|按这个安排)(?:吧|就行)?$/u.test(
			text,
		)
	)
		return "yes";
}
