// src/hooks/useBrand.ts
// 品牌配置 React Hook：启动时拉取远程品牌信息，未就绪前使用空占位结构（无硬编码文案）
import { useEffect, useState } from 'react';
import {
  getBrandConfig,
  EMPTY_BRAND_CONFIG,
  type BrandConfig,
} from '../services/brand';

export function useBrandConfig(): { brand: BrandConfig; ready: boolean } {
  const [brand, setBrand] = useState<BrandConfig>(EMPTY_BRAND_CONFIG);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let alive = true;
    getBrandConfig()
      .then((cfg) => {
        if (alive) {
          setBrand(cfg);
          setReady(true);
        }
      })
      .catch(() => {
        if (alive) setReady(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  return { brand, ready };
}
