import { useMemo } from 'react';

/**
 * 主界面随机图形装饰层
 * 小树 / 星星 / 爱心（纯 SVG 绘制），品牌绿/薄荷色系、低透明度 50%~65%、尺寸 32~80px，
 * 固定覆盖整个背景层，pointer-events-none 不遮挡任何交互。
 * 位于毛玻璃容器之下，透过半透明毛玻璃隐约可见，营造活泼提亮氛围。
 */

type DecorType = 'tree' | 'star' | 'heart';

interface DecorItem {
  id: number;
  type: DecorType;
  left: number; // 百分比
  top: number; // 百分比
  size: number; // px
  rotate: number; // deg
  opacity: number; // 0.5 ~ 0.65
}

const DECOR_COLORS = ['#1b5a41', '#2a7355', '#10b981', '#047857', '#059669', '#34d399'];

function DecorSvg({ type, color }: { type: DecorType; color: string }) {
  if (type === 'tree') {
    return (
      <>
        {/* 树冠：三重叠三角形 */}
        <path d="M12 2.5 L18.5 10.5 H15 L20.5 17.5 H3.5 L9 10.5 H5.5 Z" fill={color} />
        {/* 树干 */}
        <path d="M10.5 15.5 H13.5 V21 H10.5 Z" fill="#1b5a41" opacity="0.75" />
      </>
    );
  }
  if (type === 'star') {
    return (
      <path
        d="M12 2 L14.6 8.4 L21.5 9.1 L16.4 13.6 L18 20.4 L12 16.9 L6 20.4 L7.6 13.6 L2.5 9.1 L9.4 8.4 Z"
        fill={color}
      />
    );
  }
  // heart
  return (
    <path
      d="M12 21 C9.2 18.9 4.5 15.4 2.9 11.6 C1.4 8.1 3.6 4.4 7.2 4.4 C9.4 4.4 11 5.8 12 7.4 C13 5.8 14.6 4.4 16.8 4.4 C20.4 4.4 22.6 8.1 21.1 11.6 C19.5 15.4 14.8 18.9 12 21 Z"
      fill={color}
    />
  );
}

export default function BackgroundDecor() {
  const items = useMemo<DecorItem[]>(() => {
    const count = 16 + Math.floor(Math.random() * 13); // 16 ~ 28 个，活泼密度
    const list: DecorItem[] = [];
    for (let i = 0; i < count; i += 1) {
      list.push({
        id: i,
        type: (['tree', 'star', 'heart'] as DecorType[])[Math.floor(Math.random() * 3)],
        left: Math.random() * 100,
        top: Math.random() * 100,
        size: 32 + Math.random() * 48,
        rotate: Math.random() * 360,
        opacity: 0.5 + Math.random() * 0.15,
      });
    }
    return list;
  }, []);

  return (
    <div className="pointer-events-none absolute inset-0 z-0 overflow-hidden" aria-hidden="true">
      {items.map((item) => {
        const color = DECOR_COLORS[item.id % DECOR_COLORS.length];
        return (
          <svg
            key={item.id}
            viewBox="0 0 24 24"
            width={item.size}
            height={item.size}
            className="absolute"
            style={{
              left: `${item.left}%`,
              top: `${item.top}%`,
              transform: `rotate(${item.rotate}deg)`,
              opacity: item.opacity,
            }}
          >
            <DecorSvg type={item.type} color={color} />
          </svg>
        );
      })}
    </div>
  );
}
