/**
 * 国家/地区选项（SRC 孩子注册与资料编辑共享）
 *
 * 约定：
 * - value 为英文名称，直接作为 children.country 存储值（保持历史兼容，不用 ISO 代码）
 * - label 为「中文（English）」展示文本
 * - Other 为自由填写入口：选择后由各页面显示输入框，把填写内容直接作为 country 保存
 */

export const COUNTRY_OTHER = "Other";

export const COUNTRY_OPTIONS: { value: string; label: string }[] = [
  // 原有选项（保留）
  { value: "Canada", label: "加拿大（Canada）" },
  { value: "USA", label: "美国（USA）" },
  { value: "UK", label: "英国（UK）" },
  { value: "Australia", label: "澳大利亚（Australia）" },
  { value: "Singapore", label: "新加坡（Singapore）" },
  { value: "Hong Kong", label: "中国香港（Hong Kong）" },
  // 新增 - 欧洲
  { value: "France", label: "法国（France）" },
  { value: "Germany", label: "德国（Germany）" },
  { value: "Netherlands", label: "荷兰（Netherlands）" },
  { value: "Belgium", label: "比利时（Belgium）" },
  { value: "Spain", label: "西班牙（Spain）" },
  { value: "Italy", label: "意大利（Italy）" },
  { value: "Switzerland", label: "瑞士（Switzerland）" },
  // 新增 - 亚洲
  { value: "Japan", label: "日本（Japan）" },
  { value: "Malaysia", label: "马来西亚（Malaysia）" },
  { value: "South Korea", label: "韩国（South Korea）" },
  { value: "Thailand", label: "泰国（Thailand）" },
  { value: "Indonesia", label: "印度尼西亚（Indonesia）" },
  // 新增 - 大洋洲
  { value: "New Zealand", label: "新西兰（New Zealand）" },
  // 新增 - 其他
  { value: "UAE", label: "阿联酋（UAE）" },
  // 自由填写
  { value: COUNTRY_OTHER, label: "其他（Other）" },
];

/** 判断某 country 值是否为列表中可直接选择的常见选项（含 Other 本身） */
export function isKnownCountry(value: string | null | undefined): boolean {
  if (!value) return false;
  return COUNTRY_OPTIONS.some((c) => c.value === value);
}

/**
 * 解析最终保存的国家值：
 * - 非 Other 选项 → 原值
 * - Other 且填写了内容 → 填写内容（trim 后）
 * - Other 且未填写 → 返回 null（由调用方决定拒绝或保留原值）
 */
export function resolveCountry(country: string, countryOther: string): string | null {
  if (country !== COUNTRY_OTHER) return country;
  const custom = (countryOther || "").trim();
  if (!custom) return null;
  return custom;
}
