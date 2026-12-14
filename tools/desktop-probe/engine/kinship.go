//go:build windows

package engine

// kinship.go：按引用或名称点击之前的身份复查。
// 原先要求落点上的元素与目标「角色、名称、矩形」完全一致，浏览器和表格里几乎过不了：
// 命中的常是包着按钮的单元（dataitem "详细 删除" 里放着 button "详细"）、菜单项里的内层容器，
// 模型拿到的永远是 stale_ref，只能退回坐标点击（2026-12-14 实机：Find(action=click) 三次全中）。
// 改为看亲缘：落点元素是目标本身、目标的后代（点在目标里面）或目标的祖先（目标仍在里面、
// 位置未变）都算对上；盖在上面的浮层、挪过来的别的东西与目标没有亲缘关系，仍然算失效。

// kinDepth：向上找几层父元素。菜单项、单元到里面按钮的层级都很浅。
const kinDepth = 8

// kinSearchAllowed：落点元素是不是目标的祖先，且小到值得在它里面找一遍。
// 整页容器（document 一类）包着目标说明不了什么，不找。
func kinSearchAllowed(hit, want Rect) bool {
	if want.Empty() || hit.Empty() || !containsRect(hit, want) {
		return false
	}
	// int64 防止大屏上的矩形相乘溢出。
	return int64(hit.W)*int64(hit.H) <= 64*int64(want.W)*int64(want.H)
}

// isTarget：元素 e 是不是目标。知道身份时只认身份，否则按角色、名称、矩形。
func (c *uiaClient) isTarget(e obj, want Node) bool {
	if want.runtimeID != "" {
		return elementRuntimeID(e) == want.runtimeID
	}
	n := c.rowCore(e, 0)
	return n.Enabled && !n.Offscreen && !n.Rect.Empty() && n.Rect == want.Rect && n.Role == want.Role && n.Name == want.Name
}

// kinElement：落点元素 hit 不是目标本身时，在它的亲缘里找代表目标的元素，找不到返回 0。
// 先向上（hit 是目标的后代），再向下（hit 是目标的祖先）。只在 UIA 线程上调用，返回的元素归调用方释放。
func (c *uiaClient) kinElement(hit obj, want Node) (obj, error) {
	if want.runtimeID == "" && want.Name == "" {
		return 0, nil
	}
	var held []obj
	defer func() { releaseObjs(held) }()
	current := hit
	for depth := 0; depth < kinDepth; depth++ {
		parent, err := parentElement(c.walker, current, c.cacheElem)
		if err != nil || parent == 0 {
			break
		}
		if c.isTarget(parent, want) {
			return parent, nil
		}
		held = append(held, parent)
		current = parent
	}
	if want.Name == "" || !kinSearchAllowed(c.rowCore(hit, 0).Rect, want.Rect) {
		return 0, nil
	}
	cond, err := c.auto.nameCondition(want.Name)
	if err != nil {
		return 0, err
	}
	defer cond.release()
	arr, err := hit.findAllBuildCache(treeScopeDescendants, cond, c.cacheElem)
	if err != nil || arr == 0 {
		return 0, err
	}
	defer arr.release()
	n, err := arr.arrayLength()
	if err != nil {
		return 0, err
	}
	for i := int32(0); i < n; i++ {
		child, err := arr.arrayItem(i)
		if err != nil || child == 0 {
			continue
		}
		if c.isTarget(child, want) {
			return child, nil
		}
		child.release()
	}
	return 0, nil
}

// resolveAt：落点上的元素就是目标时返回它本身，否则在亲缘里找。都不行时给出落点上的元素说明。
// 调用方释放 fresh；返回的元素若不是 fresh，由调用方释放。
func (c *uiaClient) resolveAt(fresh obj, want Node) (obj, string, error) {
	row := c.rowCore(fresh, 0)
	same := row.Enabled && !row.Offscreen && !row.Rect.Empty() && row.Rect == want.Rect &&
		row.Role == want.Role && row.Name == want.Name
	if !same && want.runtimeID != "" && elementRuntimeID(fresh) == want.runtimeID {
		// 同一个元素、矩形差了一两个像素（缩放与边框）：按身份直接认。
		same = true
	}
	if same {
		return fresh, "", nil
	}
	related, err := c.kinElement(fresh, want)
	if err != nil || related != 0 {
		return related, "", err
	}
	return 0, describe(row), nil
}
