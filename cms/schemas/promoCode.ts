import { defineType } from 'sanity'

export default defineType({
  name: 'promoCode',
  title: 'كود خصم',
  type: 'document',
  icon: () => '🎟️',
  fields: [
    {
      name: 'code', title: 'الكود', type: 'string', description: 'حروف كبيرة وأرقام فقط — مثال: SUMMER20',
      validation: (Rule) => Rule.required()
        .regex(/^[A-Z0-9_-]+$/, { name: 'promo code format' })
        .max(30)
        .error('الكود يجب أن يحتوي حروف كبيرة وأرقام فقط، بدون مسافات'),
    },
    {
      name: 'discountType',
      title: 'نوع الخصم',
      type: 'string',
      options: {
        list: [
          { title: 'نسبة مئوية (%)', value: 'percentage' },
          { title: 'مبلغ ثابت (€)', value: 'fixed' },
          { title: '🚚 شحن مجاني', value: 'free_shipping' },
        ],
      },
      description:
        'شحن مجاني: يلغي سعر الشحن فقط، ولا يخصم من سعر المنتجات. مع "المنتجات المعنية" يعمل فقط حين تكون كل منتجات السلة من تلك القائمة.',
      validation: (Rule) => Rule.required().error('اختر نوع الخصم'),
    },
    {
      name: 'discountValue', title: 'قيمة الخصم', type: 'number',
      description: 'مثال: 20 لـ 20% أو 50 لـ 50€ — لا يُستعمل مع الشحن المجاني',
      hidden: ({ document }) => document?.discountType === 'free_shipping',
      validation: (Rule) => Rule.min(0).custom((value, context) => {
        const doc = context.document as any
        if (doc?.discountType === 'free_shipping') return true
        if (typeof value !== 'number') return 'قيمة الخصم مطلوبة'
        if (doc?.discountType === 'percentage' && typeof value === 'number' && value > 100) {
          return 'النسبة لا يمكن أن تتجاوز 100%'
        }
        return true
      }),
    },
    {
      name: 'minOrderAmount', title: 'الحد الأدنى للطلب (€)', type: 'number',
      validation: (Rule) => Rule.min(0),
    },
    {
      name: 'maxUses', title: 'الحد الأقصى للاستخدامات', type: 'number',
      validation: (Rule) => Rule.min(1),
    },
    { name: 'currentUses', title: 'الاستخدامات الحالية', type: 'number', initialValue: 0, readOnly: true },
    { name: 'validFrom', title: 'صالح من', type: 'datetime' },
    {
      name: 'validUntil', title: 'صالح حتى', type: 'datetime',
      validation: (Rule) => Rule.custom((value, context) => {
        if (!value) return true
        const doc = context.document as Record<string, unknown> | undefined
        const validFrom = doc?.validFrom as string | undefined
        if (validFrom && new Date(value as string) <= new Date(validFrom)) {
          return 'تاريخ الانتهاء يجب أن يكون بعد تاريخ البدء'
        }
        return true
      }),
    },
    { name: 'isActive', title: 'نشط', type: 'boolean', initialValue: true },
    {
      name: 'applicableProductTypes',
      title: 'أنواع المنتجات المعنية (فارغ = الكل)',
      description:
        'مثال: اختر «دراجة» لكود خصم على الدراجات فقط — يشمل كل دراجة، حتى التي تُضاف لاحقاً. النسبة والمبلغ الثابت يُخصمان من هذه المنتجات فقط، ويُرفض الكود إن لم تكن في السلة. الشحن المجاني يُقبل فقط حين تكون كل منتجات السلة منها.',
      type: 'array',
      of: [{ type: 'string' }],
      options: {
        list: [
          { title: '🚲 دراجة', value: 'bike' },
          { title: '🔧 قطعة غيار', value: 'spare_part' },
          { title: '🎒 إكسسوار', value: 'accessory' },
          { title: '🧸 أطفال', value: 'kids_car' },
          { title: '📦 أخرى', value: 'other' },
        ],
        layout: 'grid',
      },
    },
    {
      name: 'applicableProducts',
      title: 'المنتجات المعنية (فارغ = الكل)',
      description:
        'منتجات بعينها، تُضاف إلى الأنواع أعلاه. النسبة والمبلغ الثابت يُخصمان من هذه المنتجات فقط؛ الشحن المجاني يُقبل فقط حين تكون كل منتجات السلة منها.',
      type: 'array',
      of: [{ type: 'reference', to: [{ type: 'product' }] }],
    },
  ],
  preview: {
    select: { title: 'code', type: 'discountType', value: 'discountValue', active: 'isActive' },
    prepare({ title, type, value, active }) {
      const discount = type === 'free_shipping' ? '🚚 شحن مجاني' : type === 'percentage' ? `${value}%` : `${value}€`
      return { title: title || 'كود', subtitle: `${discount} ${active ? '✅ نشط' : '❌ غير نشط'}` }
    },
  },
})
