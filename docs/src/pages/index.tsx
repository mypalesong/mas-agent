import type {ReactNode} from 'react';
import clsx from 'clsx';
import Link from '@docusaurus/Link';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';

import styles from './index.module.css';

function HomepageHeader() {
  const {siteConfig} = useDocusaurusContext();
  return (
    <header className={clsx('hero hero--primary', styles.heroBanner)}>
      <div className="container">
        <Heading as="h1" className="hero__title">
          {siteConfig.title}
        </Heading>
        <p className="hero__subtitle">{siteConfig.tagline}</p>
        <div className={styles.buttons}>
          <Link
            className="button button--secondary button--lg"
            to="/docs/intro">
            시작하기
          </Link>
        </div>
      </div>
    </header>
  );
}

function FeatureList() {
  const features = [
    {
      title: '독립적 배포',
      description: '각 Agent를 독립적인 마이크로서비스로 배포하고 스케일링할 수 있습니다.',
    },
    {
      title: 'FastAPI 기반',
      description: '고성능 비동기 Python 프레임워크인 FastAPI로 Agent 서비스를 구현합니다.',
    },
    {
      title: 'LangGraph 통합',
      description: 'LangGraph를 활용하여 복잡한 Agent 워크플로우를 구성합니다.',
    },
  ];

  return (
    <section className={styles.features}>
      <div className="container">
        <div className="row">
          {features.map((feature, idx) => (
            <div key={idx} className={clsx('col col--4')}>
              <div className="text--center padding-horiz--md">
                <Heading as="h3">{feature.title}</Heading>
                <p>{feature.description}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

export default function Home(): ReactNode {
  const {siteConfig} = useDocusaurusContext();
  return (
    <Layout
      title="Home"
      description="MSA 기반 Multi-Agent System 설계 가이드">
      <HomepageHeader />
      <main>
        <FeatureList />
      </main>
    </Layout>
  );
}
